import { test } from 'node:test';
import assert from 'node:assert/strict';
import { filterCandidates } from './filter.js';
import type { Product } from '../product.js';

/**
 * 筛选纯函数对拍（v0.3.1，§4.3 / V-03）。注入固定 products，零 LLM / 零网络，确定性可穷举。
 */

const PRODUCTS: Product[] = [
  {
    id: 'P1',
    title: '男士T恤 黑色',
    price: 59,
    stock: 8,
    variants: [
      { id: 'V1', sku: 'A-S', price: 59, locations: [{ locationId: 'L1', available: 8 }] },
      { id: 'V2', sku: 'A-L', price: 69, locations: [{ locationId: 'L1', available: 2 }, { locationId: 'L2', available: 1 }] },
    ],
  },
  {
    id: 'P2',
    title: '女士牛仔裤 蓝色',
    price: 129,
    stock: 45,
    variants: [{ id: 'V3', sku: 'B-M', price: 129, locations: [{ locationId: 'L1', available: 45 }] }],
  },
  {
    id: 'P3',
    title: '运动跑步鞋 白色',
    price: 299,
    stock: 3,
    variants: [{ id: 'V4', sku: 'C-42', price: 299, locations: [{ locationId: 'L1', available: 3 }] }],
  },
];

test('stockLt：库存低于阈值（product 维度）', () => {
  const c = filterCandidates(PRODUCTS, { stockLt: 10 });
  assert.deepEqual(c.map((x) => x.qualifiedId).sort(), ['P1', 'P3']); // 8 / 3 < 10
});

test('stockGt：库存高于阈值', () => {
  const c = filterCandidates(PRODUCTS, { stockGt: 10 });
  assert.deepEqual(c.map((x) => x.qualifiedId), ['P2']); // 仅 45 > 10
});

test('priceBetween：价格区间闭区间', () => {
  const c = filterCandidates(PRODUCTS, { priceBetween: [50, 130] });
  assert.deepEqual(c.map((x) => x.qualifiedId).sort(), ['P1', 'P2']); // 59 / 129 在区间
});

test('titleContains：标题关键字（近似类目）', () => {
  const c = filterCandidates(PRODUCTS, { titleContains: '鞋' });
  assert.deepEqual(c.map((x) => x.qualifiedId), ['P3']);
});

test('多条件 AND 组合', () => {
  const c = filterCandidates(PRODUCTS, { stockLt: 10, priceBetween: [50, 100] });
  assert.deepEqual(c.map((x) => x.qualifiedId), ['P1']); // 8<10 且 59 在区间；P3 价 299 出局
});

test('variantLevel：按 variant 逐个评估，产出 variant 限定候选', () => {
  // V1 库存 8、V2 库存 2+1=3，都 < 10 → 两 variant 候选。
  const c = filterCandidates(PRODUCTS, { stockLt: 10, variantLevel: true, titleContains: 'T恤' });
  assert.deepEqual(c.map((x) => x.qualifiedId).sort(), ['P1::variant=V1', 'P1::variant=V2']);
  // 候选带 sku 与该 variant 各 location 库存之和。
  const v2 = c.find((x) => x.qualifiedId === 'P1::variant=V2')!;
  assert.equal(v2.sku, 'A-L');
  assert.equal(v2.stock, 3);
  assert.equal(v2.price, 69);
});

test('variantLevel：variant 维度也施 stockGt（只命中满足的 variant）', () => {
  const c = filterCandidates(PRODUCTS, { stockGt: 5, variantLevel: true, titleContains: 'T恤' });
  assert.deepEqual(c.map((x) => x.qualifiedId), ['P1::variant=V1']); // 仅 V1(8)>5；V2(3) 出局
});

test('空 spec → 全部命中（product 维度）', () => {
  const c = filterCandidates(PRODUCTS, {});
  assert.equal(c.length, 3);
});

test('无命中 → 空数组', () => {
  assert.deepEqual(filterCandidates(PRODUCTS, { stockLt: 0 }), []);
});
