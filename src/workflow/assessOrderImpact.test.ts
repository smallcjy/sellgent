import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assessOrderImpactTool, filterAffectedOrders } from './assessOrderImpact.js';
import type { ProductStore } from '../domain/productStore.js';
import type { Product } from '../domain/product.js';
import type { Order, OrderStatus } from '../domain/order.js';
import type { OrderStore } from '../domain/orderStore.js';
import type { StoreBundle } from '../tools/registry.js';
import { PartialFetchError } from '../platform/shopify/errors.js';

/**
 * assess_order_impact 只读跨域工具对拍（v0.4.0 实现计划 §4.1 / 任务 1-2）。
 *
 * 断言：filterAffectedOrders 纯函数交叉过滤正确（含边界）；handler 只拉三态未履约并集、
 * 命中摘要正确；失败态（PartialFetchError 传播）与零命中态（affectedOrders:[]）可区分（V-02/V-03）；
 * 结构红线——源码无写方法、无平台 client（V-01）。零 LLM / 零网络。
 */

// ── 固定领域数据（裸 id，含空 SKU 行项以验边界） ──

/** 一个 variant 帮手：给商品挂上 SKU（assess_order_impact 从 variant.sku 取 SKU 集合）。 */
function productWithSku(id: string, sku: string): Product {
  return {
    id,
    title: `Product ${id}`,
    price: 100,
    stock: 10,
    variants: [{ id: `${id}-v1`, sku, price: 100, locations: [{ locationId: 'loc1', available: 10 }] }],
  };
}

function order(
  id: string,
  status: OrderStatus,
  lineItems: { sku?: string; title?: string; quantity?: number }[],
): Order {
  return {
    id,
    name: `#${id}`,
    status,
    createdAt: '2026-07-01T00:00:00.000Z',
    total: { amount: '100.00', currency: 'USD' },
    lineItems: lineItems.map((li, i) => ({
      id: `${id}-li-${i}`,
      title: li.title ?? 'Item',
      quantity: li.quantity ?? 1,
      sku: li.sku,
    })),
  };
}

// ── filterAffectedOrders 纯函数（穷举边界） ──

test('filterAffectedOrders：SKU 命中的订单被选出，未命中的排除', () => {
  const orders = [
    order('1001', 'unfulfilled', [{ sku: 'SKU-A', title: 'Widget A' }]),
    order('1002', 'unfulfilled', [{ sku: 'SKU-Z' }]), // 不命中
  ];
  const out = filterAffectedOrders(orders, new Set(['SKU-A']));
  assert.equal(out.length, 1);
  assert.equal(out[0].id, '1001');
  assert.equal(out[0].name, '#1001');
  assert.equal(out[0].matchedLineItems.length, 1);
  assert.equal(out[0].matchedLineItems[0].sku, 'SKU-A');
  assert.equal(out[0].matchedLineItems[0].title, 'Widget A');
});

test('filterAffectedOrders：sku 为空的行项跳过（order.ts 允许空 SKU），不误命中', () => {
  const orders = [order('1003', 'partial', [{ sku: undefined }, { sku: 'SKU-B' }])];
  const out = filterAffectedOrders(orders, new Set(['SKU-B']));
  assert.equal(out.length, 1);
  // 只有 SKU-B 那一行命中，空 SKU 行不进 matchedLineItems。
  assert.equal(out[0].matchedLineItems.length, 1);
  assert.equal(out[0].matchedLineItems[0].sku, 'SKU-B');
});

test('filterAffectedOrders：多行项部分命中——只保留命中的行项', () => {
  const orders = [
    order('1004', 'unfulfilled', [
      { sku: 'SKU-A', title: 'A' },
      { sku: 'SKU-C', title: 'C' }, // 不在 skus
      { sku: 'SKU-D', title: 'D' },
    ]),
  ];
  const out = filterAffectedOrders(orders, new Set(['SKU-A', 'SKU-D']));
  assert.equal(out.length, 1);
  assert.equal(out[0].matchedLineItems.length, 2);
  assert.deepEqual(
    out[0].matchedLineItems.map((m) => m.sku).sort(),
    ['SKU-A', 'SKU-D'],
  );
});

test('filterAffectedOrders：零命中 → 返回空数组（成功态、空结果）', () => {
  const orders = [order('1005', 'unfulfilled', [{ sku: 'SKU-Z' }])];
  const out = filterAffectedOrders(orders, new Set(['SKU-A']));
  assert.deepEqual(out, []);
});

test('filterAffectedOrders：空 skus 集合 → 零命中', () => {
  const orders = [order('1006', 'unfulfilled', [{ sku: 'SKU-A' }])];
  assert.deepEqual(filterAffectedOrders(orders, new Set()), []);
});

// ── handler（注入 Mock store） ──

/** 桩 ProductStore：get 按 map 查，挂了 SKU 的 variant；写方法调用即抛错（结构上不应被调）。 */
function stubProductStore(products: Record<string, Product>): ProductStore {
  return {
    async get(id: string) {
      return products[id] ? { ...products[id] } : null;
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
    async list() {
      throw new Error('should never be called');
    },
    async create() {
      throw new Error('should never be called');
    },
  };
}

/**
 * 桩 OrderStore：listOrders 按 status 返回预置订单；fulfillOrder 调用即抛错（结构上不应被调）。
 * failOnList=true 时 listOrders 抛 PartialFetchError（模拟拉不全）。
 */
function stubOrderStore(
  byStatus: Partial<Record<OrderStatus, Order[]>>,
  opts: { failOnList?: boolean } = {},
): OrderStore & { listCalls: OrderStatus[] } {
  const listCalls: OrderStatus[] = [];
  const store: OrderStore & { listCalls: OrderStatus[] } = {
    listCalls,
    async listOrders(options?: { status?: OrderStatus }) {
      listCalls.push(options?.status as OrderStatus);
      if (opts.failOnList) throw new PartialFetchError(0, 1, 'orders');
      return (byStatus[options!.status!] ?? []).map((o) => ({ ...o }));
    },
    async getOrder() {
      return null;
    },
    async fulfillOrder() {
      throw new Error('should never be called');
    },
    async reset() {},
  };
  return store;
}

function bundle(product: ProductStore, order: OrderStore): StoreBundle {
  return { product, order };
}

test('assess_order_impact：kind=read、baseRisk=low', () => {
  assert.equal(assessOrderImpactTool.kind, 'read');
  assert.equal(assessOrderImpactTool.baseRisk, 'low');
});

test('assess_order_impact：拉 unfulfilled/partial/on_hold 三态并集，命中订单摘要正确', async () => {
  const products = { P1: productWithSku('P1', 'SKU-MOUSE') };
  const orders = stubOrderStore({
    unfulfilled: [order('1001', 'unfulfilled', [{ sku: 'SKU-MOUSE', title: 'Wireless Mouse', quantity: 2 }])],
    partial: [order('1003', 'partial', [{ sku: 'SKU-MOUSE', title: 'Mouse again' }])],
    on_hold: [order('1005', 'on_hold', [{ sku: 'SKU-Z' }])], // 不命中
  });
  const raw = await assessOrderImpactTool.handler({ productIds: ['P1'] }, bundle(stubProductStore(products), orders));
  const out = JSON.parse(raw as string);
  // 三态各拉一次。
  assert.deepEqual(orders.listCalls.sort(), ['on_hold', 'partial', 'unfulfilled']);
  // 命中 1001 + 1003（1005 不含 SKU-MOUSE）。
  assert.equal(out.affectedOrders.length, 2);
  const byId = Object.fromEntries(out.affectedOrders.map((o: any) => [o.id, o]));
  assert.equal(byId['1001'].status, 'unfulfilled');
  assert.equal(byId['1001'].matchedLineItems[0].quantity, 2);
  assert.equal(byId['1003'].status, 'partial');
});

test('assess_order_impact：并集按 id 去重（同一订单在多态出现只计一次）', async () => {
  const products = { P1: productWithSku('P1', 'SKU-A') };
  const dup = order('2001', 'unfulfilled', [{ sku: 'SKU-A' }]);
  // 同一 id 的订单在两个 status 查询里都返回（模拟状态过滤重叠边界）→ Map by id 去重。
  const orders = stubOrderStore({ unfulfilled: [dup], partial: [dup] });
  const raw = await assessOrderImpactTool.handler({ productIds: ['P1'] }, bundle(stubProductStore(products), orders));
  const out = JSON.parse(raw as string);
  assert.equal(out.affectedOrders.length, 1);
  assert.equal(out.affectedOrders[0].id, '2001');
});

test('assess_order_impact：确实零命中 → affectedOrders:[]（成功态、空结果）', async () => {
  const products = { P1: productWithSku('P1', 'SKU-A') };
  const orders = stubOrderStore({
    unfulfilled: [order('3001', 'unfulfilled', [{ sku: 'SKU-OTHER' }])],
  });
  const raw = await assessOrderImpactTool.handler({ productIds: ['P1'] }, bundle(stubProductStore(products), orders));
  const out = JSON.parse(raw as string);
  assert.deepEqual(out.affectedOrders, []); // 空数组，非抛错
  assert.deepEqual(out.productIds, ['P1']);
});

test('assess_order_impact：listOrders 拉不全抛 PartialFetchError → 显式向上传播，不静默返回不完整列表（V-02）', async () => {
  const products = { P1: productWithSku('P1', 'SKU-A') };
  const orders = stubOrderStore({}, { failOnList: true });
  await assert.rejects(
    () => assessOrderImpactTool.handler({ productIds: ['P1'] }, bundle(stubProductStore(products), orders)),
    (e: unknown) => e instanceof PartialFetchError,
  );
});

test('assess_order_impact：商品查不到 SKU（get 返回 null）→ 不误命中，零命中返回 []（不静默当全量）', async () => {
  const orders = stubOrderStore({
    unfulfilled: [order('4001', 'unfulfilled', [{ sku: 'SKU-A' }])],
  });
  // P404 不在 products → get 返回 null → skus 集合为空 → 零命中。
  const raw = await assessOrderImpactTool.handler({ productIds: ['P404'] }, bundle(stubProductStore({}), orders));
  const out = JSON.parse(raw as string);
  assert.deepEqual(out.affectedOrders, []);
});

test('assess_order_impact：argsSchema 校验', () => {
  assert.ok(assessOrderImpactTool.argsSchema.safeParse({ productIds: ['P1'] }).success);
  assert.ok(!assessOrderImpactTool.argsSchema.safeParse({ productIds: [] }).success); // 至少一个
  assert.ok(!assessOrderImpactTool.argsSchema.safeParse({ productIds: [''] }).success); // 空字符串非法
  assert.ok(!assessOrderImpactTool.argsSchema.safeParse({}).success); // 缺 productIds
});

test('assess_order_impact：结构红线——源码不含任何写方法调用、不持平台 client（V-01 / 不变量 1）', () => {
  const __filename = fileURLToPath(import.meta.url);
  const selfDir = path.dirname(__filename);
  const implSource = fs.readFileSync(path.join(selfDir, 'assessOrderImpact.ts'), 'utf-8');
  // 无任何写方法调用（商品域 + 订单域）。
  const writeCallPattern = /\b(setPrice|setStock|adjustStock|fulfillOrder|addOrderNote)\s*\(/;
  assert.ok(!writeCallPattern.test(implSource), 'assessOrderImpact.ts 不得出现任何写方法调用');
  // 不持平台 client / 不发新平台请求（无 fetch / gqlPost / GID / GraphQL 字段名渗漏）。
  assert.ok(!/\bgqlPost\b/.test(implSource));
  assert.ok(!implSource.includes('gid://'));
  // handler 只该出现两个既有只读方法。
  assert.ok(implSource.includes('stores.product.get'));
  assert.ok(implSource.includes('stores.order.listOrders'));
});
