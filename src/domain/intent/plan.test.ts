import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { planBulkAction } from './plan.js';
import type { Candidate } from './types.js';

/**
 * 拆解纯函数对拍（v0.3.1，§4.3 / V-04）+ 领域层零写能力 grep 断言（V-02）。
 */

const CANDIDATES: Candidate[] = [
  { qualifiedId: 'P1', title: 'A', price: 59, stock: 8 },
  { qualifiedId: 'P2::variant=V9', title: 'B', sku: 'SKU-B', price: 129, stock: 3 },
];

test('planBulkAction setPrice：拆出 N 个 update_price（限定 id 进 productId）', () => {
  const calls = planBulkAction(CANDIDATES, { kind: 'setPrice', value: 49 });
  assert.deepEqual(calls, [
    { name: 'update_price', args: { productId: 'P1', newPrice: 49 } },
    { name: 'update_price', args: { productId: 'P2::variant=V9', newPrice: 49 } },
  ]);
});

test('planBulkAction setStock：默认 absolute', () => {
  const calls = planBulkAction(CANDIDATES, { kind: 'setStock', value: 50 });
  assert.deepEqual(calls, [
    { name: 'update_stock', args: { productId: 'P1', mode: 'absolute', value: 50 } },
    { name: 'update_stock', args: { productId: 'P2::variant=V9', mode: 'absolute', value: 50 } },
  ]);
});

test('planBulkAction setStock：delta 模式透传', () => {
  const calls = planBulkAction([CANDIDATES[0]], { kind: 'setStock', value: 10, stockMode: 'delta' });
  assert.deepEqual(calls, [
    { name: 'update_stock', args: { productId: 'P1', mode: 'delta', value: 10 } },
  ]);
});

test('planBulkAction 空候选 → 空调用序列', () => {
  assert.deepEqual(planBulkAction([], { kind: 'setPrice', value: 1 }), []);
});

/**
 * V-02 硬断言：领域层 intent 目录绝不引用 store 写方法 / 平台 client / 网络。
 * 静态扫源码（含本测自身，但本测只在字符串里出现关键字，需排除注释/字符串——
 * 改为只扫实现文件 filter.ts / plan.ts / types.ts / findProducts.ts）。
 */
test('V-02：领域层 intent 实现文件无 store 写方法 / 网络调用', async () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const files = ['filter.ts', 'plan.ts', 'types.ts', 'findProducts.ts'];
  const forbidden = [/\.setPrice\(/, /\.setStock\(/, /\.adjustStock\(/, /gqlPost/, /\bfetch\(/];
  for (const f of files) {
    const src = await readFile(resolve(dir, f), 'utf-8');
    for (const re of forbidden) {
      assert.ok(!re.test(src), `${f} 不应含 ${re}（领域层零写能力，不变量 1）`);
    }
  }
});
