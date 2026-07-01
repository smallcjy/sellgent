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

async function freshStore(): Promise<MockProductStore> {
  const store = new MockProductStore();
  await store.load();
  return store;
}

/** v0.3.2：handler 现收执行层依赖包（stores），商品线包一层即可。 */
function bundle(product: ProductStore): StoreBundle {
  return { product, order: new MockOrderStore() };
}

test('注册表含五工具且 kind 正确', () => {
  const reg = buildRegistry();
  assert.equal(reg.list().length, 5);
  assert.equal(reg.get('query_product')!.kind, 'read');
  assert.equal(reg.get('update_price')!.kind, 'write');
  assert.equal(reg.get('update_stock')!.kind, 'write');
  assert.equal(reg.get('list_products')!.kind, 'read'); // v0.2.2：批量读，与写防护物理隔离
  assert.equal(reg.get('find_products')!.kind, 'read'); // v0.3.1：领域筛选，零写能力
});

test('toOpenAITools 不暴露实现细节', () => {
  const reg = buildRegistry();
  const tools = reg.toOpenAITools();
  const json = JSON.stringify(tools);
  assert.ok(!/mock/i.test(json), '工具 schema 不应含 Mock/ERP 字样');
  assert.ok(!/cursor|throttle|"cost"/i.test(json), '工具 schema 不应含分页 / 限流脏细节（不变量 2）');
  assert.equal(tools.length, 5);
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
