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

test('list 无 ids → 返回全部商品（v0.2.2，NF-2.2）', async () => {
  const store = await freshStore();
  const all = await store.list();
  assert.equal(all.length, 3);
  assert.deepEqual([...all].map((p) => p.id).sort(), ['SKU12345', 'SKU24680', 'SKU67890']);
});

test('list 传 ids → 按 id 过滤', async () => {
  const store = await freshStore();
  const some = await store.list({ ids: ['SKU12345', 'SKU24680'] });
  assert.deepEqual(some.map((p) => p.id).sort(), ['SKU12345', 'SKU24680']);
});

test('list 缺失 id 安全跳过（不抛）', async () => {
  const store = await freshStore();
  const some = await store.list({ ids: ['SKU12345', 'NOPE'] });
  assert.deepEqual(some.map((p) => p.id), ['SKU12345']);
});

test('list 返回副本，外部修改不污染存储', async () => {
  const store = await freshStore();
  const all = await store.list();
  all[0].price = 9999;
  assert.notEqual((await store.get(all[0].id))!.price, 9999);
});

/**
 * v0.3.1 加厚：多 variant / 多 location 内存形态 + 限定 id 寻址（双实现一致，不变量 5）。
 * 用临时种子文件注入加厚商品（无 variants 的扁平种子走 normalize，见上面既有测试）。
 */

import { writeFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function thickStore(): Promise<MockProductStore> {
  const dir = await mkdtemp(join(tmpdir(), 'mock-seed-'));
  const seedPath = join(dir, 'seed.json');
  await writeFile(
    seedPath,
    JSON.stringify([
      {
        id: 'P1',
        title: 'Multi-variant Tee',
        price: 10,
        stock: 5,
        variants: [
          {
            id: 'V1',
            sku: 'SKU-A',
            price: 10,
            locations: [
              { locationId: 'L1', locationName: 'Main', available: 5 },
              { locationId: 'L2', locationName: 'Warehouse', available: 3 },
            ],
          },
          { id: 'V2', sku: 'SKU-B', price: 20, locations: [{ locationId: 'L1', available: 8 }] },
        ],
      },
    ]),
  );
  const store = new MockProductStore(seedPath);
  await store.load();
  return store;
}

test('加厚 get：裸 id → 默认 variant@location 投影 price/stock + 带 variants', async () => {
  const store = await thickStore();
  const p = (await store.get('P1'))!;
  assert.equal(p.price, 10); // V1 价
  assert.equal(p.stock, 5); // V1@L1 库存
  assert.equal(p.variants?.length, 2);
});

test('加厚 get：限定 variant@location → price/stock 取目标粒度值（不变量 2）', async () => {
  const store = await thickStore();
  const p = (await store.get('P1::variant=V2@location=L1'))!;
  assert.equal(p.price, 20); // V2 价
  assert.equal(p.stock, 8); // V2@L1
});

test('加厚 get：variant 经 sku 寻址', async () => {
  const store = await thickStore();
  const p = (await store.get('P1::variant=SKU-A@location=L2'))!;
  assert.equal(p.stock, 3); // V1@L2
});

test('加厚 setPrice：限定 variant 只改目标 variant', async () => {
  const store = await thickStore();
  await store.setPrice('P1::variant=V2', 99);
  assert.equal((await store.get('P1::variant=V2'))!.price, 99);
  assert.equal((await store.get('P1::variant=V1'))!.price, 10); // 其他 variant 不变
});

test('加厚 setStock：限定 location 只改目标 location（绝对设值）', async () => {
  const store = await thickStore();
  await store.setStock('P1::variant=V1@location=L2', 50);
  assert.equal((await store.get('P1::variant=V1@location=L2'))!.stock, 50);
  assert.equal((await store.get('P1::variant=V1@location=L1'))!.stock, 5); // 其他 location 不变
});

test('加厚写：找不到 variant / location → 明确失败（不变量 2）', async () => {
  const store = await thickStore();
  await assert.rejects(() => store.setPrice('P1::variant=NOPE', 1));
  await assert.rejects(() => store.setStock('P1::variant=V1@location=L999', 1));
});

test('扁平种子 normalize：旧扁平商品合成单 variant 单 location（向后兼容，不变量 3）', async () => {
  const store = await freshStore();
  const p = (await store.get('SKU12345'))!;
  assert.equal(p.variants?.length, 1);
  assert.equal(p.variants?.[0].sku, 'SKU12345');
  assert.equal(p.variants?.[0].price, 59);
  assert.equal(p.variants?.[0].locations[0].available, 120);
});

/**
 * v0.5.1 create 三态（实现计划 §8 测试表）：默认成功 / failOnCreate / timeoutOnCreate / 非法 draft。
 */

function draft(overrides: Partial<import('../domain/product.js').ProductDraft> = {}) {
  return {
    title: 'New Product',
    variants: [{ sku: 'NEW-SKU', price: 15, inventory: [{ locationId: 'L1', quantity: 10 }] }],
    ...overrides,
  };
}

test('create 默认成功：存入内存，get/list 随即可读到（验收 2/5 executed）', async () => {
  const store = await freshStore();
  const before = await store.list();
  const created = await store.create(draft());
  assert.equal(created.title, 'New Product');
  assert.equal(created.price, 15);
  assert.equal(created.stock, 10);
  const fetched = await store.get(created.id);
  assert.ok(fetched);
  assert.equal(fetched.id, created.id);
  const after = await store.list();
  assert.equal(after.length, before.length + 1);
  assert.equal(store.createCalls, 1);
});

test('create failOnCreate：抛错、无残留实体（验收 5 failed）', async () => {
  const store = await freshStore();
  store.failOnCreate = true;
  const before = await store.list();
  await assert.rejects(() => store.create(draft()));
  const after = await store.list();
  assert.equal(after.length, before.length); // 无残留
});

test('create timeoutOnCreate：抛 UnknownWriteError、恰好一次调用（验收 5 unknown / NF-1.4，不自动重试）', async () => {
  const store = await freshStore();
  store.timeoutOnCreate = true;
  await assert.rejects(() => store.create(draft()), /./);
  assert.equal(store.createCalls, 1); // 恰好一次，未被上层重试
});

test('create 非法 draft（空标题）：前置校验拒绝，未计数、未触达存储（验收 6 / NF-2.2）', async () => {
  const store = await freshStore();
  await assert.rejects(() => store.create(draft({ title: '' })));
  assert.equal(store.createCalls, 0);
});

test('create 非法 draft（空 variants）：前置校验拒绝，未计数', async () => {
  const store = await freshStore();
  await assert.rejects(() => store.create(draft({ variants: [] })));
  assert.equal(store.createCalls, 0);
});

test('create 非法 draft（负价）：前置校验拒绝，未计数', async () => {
  const store = await freshStore();
  await assert.rejects(() =>
    store.create(draft({ variants: [{ sku: 'X', price: -1 }] })),
  );
  assert.equal(store.createCalls, 0);
});

test('isReversible：create_product 恒不可逆，其余条目恒可逆（NF-1.3，向后兼容）', async () => {
  const store = await freshStore();
  const entry = (name: string) =>
    ({ toolCall: { name } }) as unknown as import('../logging/operationLog.js').OperationLogEntry;
  assert.equal(store.isReversible(entry('create_product')), false);
  assert.equal(store.isReversible(entry('set_price')), true);
  assert.equal(store.isReversible(entry('fulfill_order')), true);
});
