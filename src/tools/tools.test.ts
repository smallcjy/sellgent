import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MockProductStore } from '../mock/mockProductStore.js';
import { MockOrderStore } from '../mock/mockOrderStore.js';
import type { StoreBundle } from './registry.js';
import type { ProductStore } from '../domain/productStore.js';
import { buildRegistry } from './index.js';
import { updatePriceTool } from './updatePrice.js';
import { updateStockTool } from './updateStock.js';
import { queryProductTool } from './queryProduct.js';
import { listProductsTool } from './listProducts.js';
import { queryOrderTool } from './queryOrder.js';
import { listOrdersTool } from './listOrders.js';
import { fulfillOrderTool } from './fulfillOrder.js';
import { createProductTool } from './createProduct.js';
import type { Order } from '../domain/order.js';
import type { OrderStore } from '../domain/orderStore.js';

async function freshStore(): Promise<MockProductStore> {
  const store = new MockProductStore();
  await store.load();
  return store;
}

/** handler 收执行层依赖包（stores），商品线包一层即可。 */
function bundle(product: ProductStore): StoreBundle {
  return { product, order: new MockOrderStore() };
}

/** 订单线专用 bundle：product 占位（订单工具不触），order 注入桩以便断言调用。 */
function orderBundle(order: OrderStore): StoreBundle {
  return { product: {} as ProductStore, order };
}

test('注册表含十五工具且 kind 正确', () => {
  const reg = buildRegistry(0.3, []);
  assert.equal(reg.list().length, 15);
  assert.equal(reg.get('query_product')!.kind, 'read');
  assert.equal(reg.get('update_price')!.kind, 'write');
  assert.equal(reg.get('update_stock')!.kind, 'write');
  assert.equal(reg.get('list_products')!.kind, 'read'); // 批量读，与写防护物理隔离
  assert.equal(reg.get('find_products')!.kind, 'read'); // 领域筛选，零写能力
  assert.equal(reg.get('query_order')!.kind, 'read'); // 订单查询
  assert.equal(reg.get('list_orders')!.kind, 'read'); // 列订单
  assert.equal(reg.get('fulfill_order')!.kind, 'write'); // 履约
  assert.equal(reg.get('create_product')!.kind, 'write'); // 创建商品
  assert.equal(reg.get('find_orders')!.kind, 'read'); // 订单领域筛选，零写能力
  assert.equal(reg.get('get_workflow_template')!.kind, 'read'); // 模板查表，零写能力
  assert.equal(reg.get('compute_response_price')!.kind, 'read'); // 封顶算术，零写能力
  assert.equal(reg.get('assess_stock_impact')!.kind, 'read'); // 商品域内库存快照，零写能力
  assert.equal(reg.get('assess_order_impact')!.kind, 'read'); // 跨域受影响未履约订单清单，零写能力
  assert.equal(reg.get('compute_listing_price')!.kind, 'read'); // 声明式约束层算价，LLM 只选不算
});

test('toOpenAITools 不暴露实现细节', () => {
  const reg = buildRegistry(0.3, []);
  const tools = reg.toOpenAITools();
  const json = JSON.stringify(tools);
  assert.ok(!/mock/i.test(json), '工具 schema 不应含 Mock/ERP 字样');
  // 注：宽泛的裸 `"cost"` 曾误伤 compute_listing_price 的合法业务字段 cost（商品成本价，
  // 领域含义而非平台限流细节），改为精确匹配限流/分页相关的 cost 复合词。
  assert.ok(!/cursor|throttle|estimatedCost|queryCost|throttleStatus/i.test(json), '工具 schema 不应含分页 / 限流脏细节');
  assert.ok(!/gid:\/\/|FulfillmentOrder|displayFulfillmentStatus/i.test(json), '订单工具 schema 不应含平台符号');
  assert.equal(tools.length, 15);
  assert.equal(tools[0].type, 'function');
});

test('list_products handler：无 productIds → 列全量', async () => {
  const store = await freshStore();
  const all = (await listProductsTool.handler({}, bundle(store))) as Array<{ id: string }>;
  assert.equal(all.length, 3);
});

test('list_products handler：传 productIds → 批量读指定', async () => {
  const store = await freshStore();
  const some = (await listProductsTool.handler({ productIds: ['SKU12345'] }, bundle(store))) as Array<{ id: string }>;
  assert.deepEqual(some.map((p) => p.id), ['SKU12345']);
});

test('list_products schema：productIds 可选、须为字符串数组', () => {
  assert.equal(listProductsTool.argsSchema.safeParse({}).success, true);
  assert.equal(listProductsTool.argsSchema.safeParse({ productIds: ['a', 'b'] }).success, true);
  assert.equal(listProductsTool.argsSchema.safeParse({ productIds: [1, 2] }).success, false);
});

test('query_product handler 返回商品', async () => {
  const store = await freshStore();
  const p = (await queryProductTool.handler({ productId: 'SKU12345' }, bundle(store))) as {
    price: number;
  };
  assert.equal(p.price, 59);
});

test('query_product 商品不存在抛错', async () => {
  const store = await freshStore();
  await assert.rejects(() =>
    queryProductTool.handler({ productId: 'NOPE' }, bundle(store)),
  );
});

test('update_price schema 拒绝非正价格', () => {
  assert.ok(updatePriceTool.argsSchema.safeParse({ productId: 'X', newPrice: 0 }).success === false);
  assert.ok(updatePriceTool.argsSchema.safeParse({ productId: 'X', newPrice: -1 }).success === false);
  assert.ok(updatePriceTool.argsSchema.safeParse({ productId: 'X', newPrice: 49 }).success === true);
});

test('update_price schema 拒绝缺参', () => {
  assert.equal(updatePriceTool.argsSchema.safeParse({ productId: 'X' }).success, false);
});

test('update_price handler 改价', async () => {
  const store = await freshStore();
  const p = (await updatePriceTool.handler(
    { productId: 'SKU12345', newPrice: 49 },
    bundle(store),
  )) as { price: number };
  assert.equal(p.price, 49);
});

test('update_stock absolute 拒绝负数', () => {
  const r = updateStockTool.argsSchema.safeParse({
    productId: 'X',
    mode: 'absolute',
    value: -5,
  });
  assert.equal(r.success, false);
});

test('update_stock delta 允许负数', () => {
  const r = updateStockTool.argsSchema.safeParse({
    productId: 'X',
    mode: 'delta',
    value: -5,
  });
  assert.equal(r.success, true);
});

test('update_stock 拒绝非整数', () => {
  const r = updateStockTool.argsSchema.safeParse({
    productId: 'X',
    mode: 'delta',
    value: 1.5,
  });
  assert.equal(r.success, false);
});

test('update_stock absolute handler 设绝对值', async () => {
  const store = await freshStore();
  const p = (await updateStockTool.handler(
    { productId: 'SKU67890', mode: 'absolute', value: 100 },
    bundle(store),
  )) as { stock: number };
  assert.equal(p.stock, 100);
});

test('update_stock delta handler 增减', async () => {
  const store = await freshStore();
  const p = (await updateStockTool.handler(
    { productId: 'SKU67890', mode: 'delta', value: 50 },
    bundle(store),
  )) as { stock: number };
  assert.equal(p.stock, 95);
});

// ── 订单工具 ──────────────────────────────────────────────────

/** 记录调用的最小 OrderStore 桩（只实现被调方法）。 */
function stubOrderStore(over: Partial<OrderStore> = {}): OrderStore & {
  calls: { fulfill?: [string, string | undefined]; get?: string; list?: unknown };
} {
  const calls: any = {};
  return {
    calls,
    async getOrder(id: string) {
      calls.get = id;
      return over.getOrder ? over.getOrder(id) : null;
    },
    async listOrders(options?) {
      calls.list = options;
      return over.listOrders ? over.listOrders(options) : [];
    },
    async fulfillOrder(orderId: string, unitId?: string) {
      calls.fulfill = [orderId, unitId];
      if (over.fulfillOrder) return over.fulfillOrder(orderId, unitId);
      return { id: orderId, name: `#${orderId}`, status: 'fulfilled', createdAt: '', total: { amount: '0', currency: 'USD' }, lineItems: [] } as Order;
    },
    async reset() {},
  };
}

test('query_order schema：orderId 必填非空', () => {
  assert.equal(queryOrderTool.argsSchema.safeParse({ orderId: '1001' }).success, true);
  assert.equal(queryOrderTool.argsSchema.safeParse({ orderId: '' }).success, false);
  assert.equal(queryOrderTool.argsSchema.safeParse({}).success, false);
});

test('query_order handler：命中订单 → stringify', async () => {
  const store = stubOrderStore({
    async getOrder(id) {
      return { id, name: `#${id}`, status: 'unfulfilled', createdAt: '', total: { amount: '9', currency: 'USD' }, lineItems: [] };
    },
  });
  const out = (await queryOrderTool.handler({ orderId: '1001' }, orderBundle(store))) as string;
  assert.equal(store.calls.get, '1001');
  const parsed = JSON.parse(out);
  assert.equal(parsed.id, '1001');
  assert.equal(parsed.status, 'unfulfilled');
});

test('query_order handler：未找到 → 可区分的 found:false JSON', async () => {
  const store = stubOrderStore(); // getOrder → null
  const out = (await queryOrderTool.handler({ orderId: 'NOPE' }, orderBundle(store))) as string;
  const parsed = JSON.parse(out);
  assert.equal(parsed.found, false);
  assert.equal(parsed.orderId, 'NOPE');
});

test('list_orders schema：全可选、status 须为枚举、limit 正整数', () => {
  assert.equal(listOrdersTool.argsSchema.safeParse({}).success, true);
  assert.equal(listOrdersTool.argsSchema.safeParse({ status: 'unfulfilled', limit: 5 }).success, true);
  assert.equal(listOrdersTool.argsSchema.safeParse({ status: 'shipped' }).success, false);
  assert.equal(listOrdersTool.argsSchema.safeParse({ limit: 0 }).success, false);
  assert.equal(listOrdersTool.argsSchema.safeParse({ limit: 1.5 }).success, false);
});

test('list_orders handler：把过滤项下推给 store 并 stringify', async () => {
  const store = stubOrderStore({
    async listOrders() {
      return [{ id: '1001', name: '#1001', status: 'unfulfilled', createdAt: '', total: { amount: '9', currency: 'USD' }, lineItems: [] }];
    },
  });
  const out = (await listOrdersTool.handler(
    { status: 'unfulfilled', since: '2026-06-01T00:00:00.000Z', limit: 10 },
    orderBundle(store),
  )) as string;
  assert.deepEqual(store.calls.list, { status: 'unfulfilled', since: '2026-06-01T00:00:00.000Z', limit: 10 });
  const parsed = JSON.parse(out);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].id, '1001');
});

test('fulfill_order 是写工具且 baseRisk 恒 high', () => {
  assert.equal(fulfillOrderTool.kind, 'write');
  assert.equal(fulfillOrderTool.baseRisk, 'high');
});

test('fulfill_order schema：orderId 必填、fulfillmentUnitId 可选', () => {
  assert.equal(fulfillOrderTool.argsSchema.safeParse({ orderId: '1001' }).success, true);
  assert.equal(fulfillOrderTool.argsSchema.safeParse({ orderId: '1001', fulfillmentUnitId: 'fu-1' }).success, true);
  assert.equal(fulfillOrderTool.argsSchema.safeParse({}).success, false);
  assert.equal(fulfillOrderTool.argsSchema.safeParse({ orderId: '' }).success, false);
});

test('fulfill_order loadCurrent 恒 undefined（裁决管线 fail-closed 偏严）', async () => {
  assert.equal(await fulfillOrderTool.loadCurrent!({ orderId: '1001' }, orderBundle(stubOrderStore())), undefined);
});

test('fulfill_order buildPreview 呈现不可逆目标语义', () => {
  const p = fulfillOrderTool.buildPreview!({ orderId: '1001' }, undefined);
  assert.equal(p.productId, '1001');
  assert.equal(p.action, 'Fulfill order (ship)');
  assert.match(p.targetValue, /IRREVERSIBLE/);
});

test('fulfill_order handler 以正确参数调用 stores.order.fulfillOrder', async () => {
  const store = stubOrderStore();
  await fulfillOrderTool.handler({ orderId: '1001', fulfillmentUnitId: 'fu-1001-1' }, orderBundle(store));
  assert.deepEqual(store.calls.fulfill, ['1001', 'fu-1001-1']);
});

test('fulfill_order handler 省略 unitId → 履约整单', async () => {
  const store = stubOrderStore();
  await fulfillOrderTool.handler({ orderId: '1001' }, orderBundle(store));
  assert.deepEqual(store.calls.fulfill, ['1001', undefined]);
});

// ── create_product ──

test('create_product 是写工具且 baseRisk 恒 high', () => {
  assert.equal(createProductTool.kind, 'write');
  assert.equal(createProductTool.baseRisk, 'high');
});

test('create_product schema：title 必填非空、variants 至少一个、price 非负', () => {
  assert.equal(
    createProductTool.argsSchema.safeParse({ title: 'T', variants: [{ price: 10 }] }).success,
    true,
  );
  assert.equal(createProductTool.argsSchema.safeParse({ title: '', variants: [{ price: 10 }] }).success, false);
  assert.equal(createProductTool.argsSchema.safeParse({ title: 'T', variants: [] }).success, false);
  assert.equal(
    createProductTool.argsSchema.safeParse({ title: 'T', variants: [{ price: -1 }] }).success,
    false,
  );
  assert.equal(createProductTool.argsSchema.safeParse({ variants: [{ price: 10 }] }).success, false);
});

test('create_product loadCurrent 恒 undefined（裁决管线 fail-closed 偏严，必人工确认）', async () => {
  assert.equal(
    await createProductTool.loadCurrent!({ title: 'T', variants: [{ price: 10 }] }, bundle(await freshStore())),
    undefined,
  );
});

test('create_product buildPreview 呈现「新建 + 不可逆」目标语义', () => {
  const p = createProductTool.buildPreview!(
    { title: 'New Widget', variants: [{ price: 10 }, { price: 12 }] },
    undefined,
  );
  assert.equal(p.action, 'Create product');
  assert.equal(p.productId, '(new)');
  assert.equal(p.productTitle, 'New Widget');
  assert.match(p.targetValue, /IRREVERSIBLE/);
  assert.match(p.targetValue, /2 variant/);
});

test('create_product buildSnapshot(undefined) 严格等于 {entity:"none"} 且 !== null（无 before 可区分）', () => {
  const snap = createProductTool.buildSnapshot!(undefined);
  assert.deepEqual(snap, { entity: 'none' });
  assert.notEqual(snap, null);
});

test('create_product buildSnapshot(product) 含关键字段', () => {
  const snap = createProductTool.buildSnapshot!({ id: 'NEW1', title: 'New Widget', price: 10, stock: 0 });
  assert.deepEqual(snap, { id: 'NEW1', title: 'New Widget', price: 10 });
});

test('create_product handler 以 draft 调用 stores.product.create', async () => {
  const calls: unknown[] = [];
  const store: ProductStore = {
    async get() {
      return null;
    },
    async list() {
      return [];
    },
    async setPrice() {
      throw new Error('should never be called');
    },
    async setStock() {
      throw new Error('should never be called');
    },
    async adjustStock() {
      throw new Error('should never be called');
    },
    async reset() {},
    async create(draft) {
      calls.push(draft);
      return { id: 'NEW1', title: draft.title, price: draft.variants[0].price, stock: 0 };
    },
  };
  const draft = { title: 'New Widget', variants: [{ price: 10 }] };
  const created = (await createProductTool.handler(draft, bundle(store))) as { id: string };
  assert.equal(created.id, 'NEW1');
  assert.deepEqual(calls, [draft]);
});
