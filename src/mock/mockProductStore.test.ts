import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MockProductStore } from './mockProductStore.js';

async function freshStore(): Promise<MockProductStore> {
  const store = new MockProductStore();
  await store.load();
  return store;
}

test('get 返回已知商品', async () => {
  const store = await freshStore();
  const p = await store.get('SKU12345');
  assert.ok(p);
  assert.equal(p.id, 'SKU12345');
  assert.equal(p.price, 59);
  assert.equal(p.stock, 120);
});

test('get 不存在商品返回 null', async () => {
  const store = await freshStore();
  assert.equal(await store.get('NOPE'), null);
});

test('setPrice 改价后可读到新值', async () => {
  const store = await freshStore();
  const updated = await store.setPrice('SKU12345', 49);
  assert.equal(updated.price, 49);
  assert.equal((await store.get('SKU12345'))!.price, 49);
});

test('setStock 改库存为绝对值', async () => {
  const store = await freshStore();
  await store.setStock('SKU67890', 100);
  assert.equal((await store.get('SKU67890'))!.stock, 100);
});

test('adjustStock 相对增减', async () => {
  const store = await freshStore();
  await store.adjustStock('SKU67890', 50); // 45 -> 95
  assert.equal((await store.get('SKU67890'))!.stock, 95);
  await store.adjustStock('SKU67890', -5); // 95 -> 90
  assert.equal((await store.get('SKU67890'))!.stock, 90);
});

test('adjustStock 不允许减到负数', async () => {
  const store = await freshStore();
  await assert.rejects(() => store.adjustStock('SKU24680', -100));
  // 失败后库存不变
  assert.equal((await store.get('SKU24680'))!.stock, 8);
});

test('对不存在商品写操作抛错', async () => {
  const store = await freshStore();
  await assert.rejects(() => store.setPrice('NOPE', 10));
  await assert.rejects(() => store.setStock('NOPE', 10));
  await assert.rejects(() => store.adjustStock('NOPE', 10));
});

test('reset 恢复初始值', async () => {
  const store = await freshStore();
  await store.setPrice('SKU12345', 1);
  await store.setStock('SKU12345', 1);
  await store.reset();
  const p = (await store.get('SKU12345'))!;
  assert.equal(p.price, 59);
  assert.equal(p.stock, 120);
});

test('get 返回副本，外部修改不污染存储', async () => {
  const store = await freshStore();
  const p = (await store.get('SKU12345'))!;
  p.price = 9999;
  assert.equal((await store.get('SKU12345'))!.price, 59);
});
