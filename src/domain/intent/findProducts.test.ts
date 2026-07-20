import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findProductsTool } from './findProducts.js';
import type { ProductStore } from '../productStore.js';
import type { Product } from '../product.js';
import type { StoreBundle } from '../../tools/registry.js';
import { MockOrderStore } from '../../mock/mockOrderStore.js';

/**
 * find_products 只读领域工具对拍（v0.3.1，§4.4 / V-01 / V-02 / V-03）。
 * 注入桩 store，断言：kind:read、只读（写方法调用计数 0）、候选正确。零 LLM / 零网络。
 */

const SEED: Product[] = [
  { id: 'P1', title: '男士T恤', price: 59, stock: 8 },
  { id: 'P2', title: '女士牛仔裤', price: 129, stock: 45 },
  { id: 'P3', title: '跑步鞋', price: 299, stock: 3 },
];

/** 桩 store：记 list 调用 + 写方法调用计数（写应恒为 0，不变量 1）。 */
function stubStore(): { store: ProductStore; writeCalls: () => number; listCalls: () => number } {
  let writes = 0;
  let lists = 0;
  const store: ProductStore = {
    async get() {
      return null;
    },
    async list() {
      lists++;
      return SEED.map((p) => ({ ...p }));
    },
    async setPrice() {
      writes++;
      throw new Error('should never be called');
    },
    async setStock() {
      writes++;
      throw new Error('should never be called');
    },
    async adjustStock() {
      writes++;
      throw new Error('should never be called');
    },
    async reset() {},
    async create() {
      writes++;
      throw new Error('should never be called');
    },
  };
  return { store, writeCalls: () => writes, listCalls: () => lists };
}

/** v0.3.2：handler 现收执行层依赖包（stores）；商品线包一层即可。 */
function bundle(product: ProductStore): StoreBundle {
  return { product, order: new MockOrderStore() };
}

test('find_products：kind=read（走读批，不确认）', () => {
  assert.equal(findProductsTool.kind, 'read');
});

test('find_products：筛选命中候选正确，且只读（零写调用，不变量 1 / V-02）', async () => {
  const { store, writeCalls, listCalls } = stubStore();
  const raw = await findProductsTool.handler({ stockLt: 10 }, bundle(store));
  const out = JSON.parse(raw as string);
  assert.equal(out.count, 2); // P1(8) / P3(3) < 10
  assert.deepEqual(out.candidates.map((c: any) => c.qualifiedId).sort(), ['P1', 'P3']);
  assert.equal(listCalls(), 1); // 只读拉全量一次
  assert.equal(writeCalls(), 0); // ★绝不写（结构红线）
});

test('find_products：argsSchema 校验筛选条件', () => {
  assert.ok(findProductsTool.argsSchema.safeParse({ stockLt: 10 }).success);
  assert.ok(findProductsTool.argsSchema.safeParse({ priceBetween: [10, 20] }).success);
  assert.ok(!findProductsTool.argsSchema.safeParse({ priceBetween: [10] }).success); // 须两元素
  assert.ok(!findProductsTool.argsSchema.safeParse({ stockLt: 'x' }).success);
});

test('find_products：无命中 → count 0、候选空', async () => {
  const { store } = stubStore();
  const out = JSON.parse((await findProductsTool.handler({ stockLt: 0 }, bundle(store))) as string);
  assert.equal(out.count, 0);
  assert.deepEqual(out.candidates, []);
});
