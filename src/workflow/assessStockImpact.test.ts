import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assessStockImpactTool } from './assessStockImpact.js';
import type { ProductStore } from '../domain/productStore.js';
import type { Product } from '../domain/product.js';
import type { OrderStore } from '../domain/orderStore.js';
import type { StoreBundle } from '../tools/registry.js';

/**
 * assess_stock_impact 只读工具对拍（v0.3.3 实现计划 checkpoint 4）。
 * 注入桩 store，断言：kind:read、baseRisk:low、found:true/false 快照正确、
 * 且全程零访问 stores.order（结构红线：本工具只评估商品域库存，不涉订单）。
 */

const SEED: Product[] = [
  { id: 'P1', title: '男士T恤', price: 59, stock: 8 },
  { id: 'P2', title: '女士牛仔裤', price: 129, stock: 45 },
];

/** 桩 ProductStore：get 按 SEED 查找，写方法调用即抛错（本工具结构上不应调用）。 */
function stubProductStore(): ProductStore {
  return {
    async get(id: string) {
      const p = SEED.find((x) => x.id === id);
      return p ? { ...p } : null;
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

/** 空 Proxy 充当 stores.order：一旦被访问任何属性即抛错，用以证明 handler 从未碰订单。 */
function orderTripwire(): OrderStore {
  return new Proxy({} as OrderStore, {
    get(_target, prop) {
      throw new Error(`stores.order.${String(prop)} should never be accessed`);
    },
  });
}

function bundle(product: ProductStore): StoreBundle {
  return { product, order: orderTripwire() };
}

test('assess_stock_impact：kind=read、baseRisk=low', () => {
  assert.equal(assessStockImpactTool.kind, 'read');
  assert.equal(assessStockImpactTool.baseRisk, 'low');
});

test('assess_stock_impact：存在的多个 id → snapshots 均 found:true 且 stock/title 正确，且从未访问 stores.order', async () => {
  const raw = await assessStockImpactTool.handler(
    { productIds: ['P1', 'P2'] },
    bundle(stubProductStore()),
  );
  const out = JSON.parse(raw as string);
  assert.equal(out.snapshots.length, 2);
  const byId = Object.fromEntries(out.snapshots.map((s: any) => [s.id, s]));
  assert.equal(byId.P1.found, true);
  assert.equal(byId.P1.title, '男士T恤');
  assert.equal(byId.P1.stock, 8);
  assert.equal(byId.P2.found, true);
  assert.equal(byId.P2.stock, 45);
});

test('assess_stock_impact：不存在的 id → found:false，且不与 stock:0 混淆（安全降级须可区分）', async () => {
  const raw = await assessStockImpactTool.handler(
    { productIds: ['P404'] },
    bundle(stubProductStore()),
  );
  const out = JSON.parse(raw as string);
  assert.equal(out.snapshots.length, 1);
  assert.equal(out.snapshots[0].found, false);
  assert.equal(out.snapshots[0].stock, undefined); // 绝不能把查不到静默当成库存 0
});

test('assess_stock_impact：混合存在/不存在 id → 两态并存，互不干扰', async () => {
  const raw = await assessStockImpactTool.handler(
    { productIds: ['P1', 'P404'] },
    bundle(stubProductStore()),
  );
  const out = JSON.parse(raw as string);
  const byId = Object.fromEntries(out.snapshots.map((s: any) => [s.id, s]));
  assert.equal(byId.P1.found, true);
  assert.equal(byId.P404.found, false);
});

test('assess_stock_impact：argsSchema 校验', () => {
  assert.ok(assessStockImpactTool.argsSchema.safeParse({ productIds: ['P1'] }).success);
  assert.ok(!assessStockImpactTool.argsSchema.safeParse({ productIds: [] }).success); // 至少一个
  assert.ok(!assessStockImpactTool.argsSchema.safeParse({ productIds: [''] }).success); // 空字符串非法
  assert.ok(!assessStockImpactTool.argsSchema.safeParse({}).success); // 缺 productIds
});

test('assess_stock_impact：结构红线——源码不含 stores.order 或任何写方法调用字样', () => {
  const __filename = fileURLToPath(import.meta.url);
  const selfDir = path.dirname(__filename);
  const implSource = fs.readFileSync(path.join(selfDir, 'assessStockImpact.ts'), 'utf-8');
  assert.ok(!implSource.includes('stores.order'));
  const writeCallPattern = /\b(setPrice|setStock|adjustStock|fulfillOrder|addOrderNote)\s*\(/;
  assert.ok(!writeCallPattern.test(implSource));
});
