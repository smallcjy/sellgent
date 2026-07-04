import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeResponsePrice, makeComputeResponsePriceTool } from './computeResponsePrice.js';

/**
 * compute_response_price 只读工具对拍（v0.3.3）。
 * 纯函数 computeResponsePrice 穷举边界；工具规格断言 kind/baseRisk/默认 cap 覆盖；
 * 静态断言本文件源码不含任何写方法调用字样（结构红线：handler 连 stores 都拿不到）。
 */

test('computeResponsePrice：竞品价高于封顶价 → 返回竞品价', () => {
  // currentPrice=100, cap=0.3 → floor=70；竞品价=80 > floor → 跟进竞品价
  assert.equal(computeResponsePrice(100, 80, 0.3), 80);
});

test('computeResponsePrice：竞品价低于封顶价 → 返回封顶价（floor）', () => {
  // currentPrice=100, cap=0.3 → floor=70；竞品价=50 < floor → 封顶于 70
  assert.equal(computeResponsePrice(100, 50, 0.3), 70);
});

test('computeResponsePrice：竞品价恰好等于封顶价 → 返回该值', () => {
  assert.equal(computeResponsePrice(100, 70, 0.3), 70);
});

test('computeResponsePrice：cap=0（不允许任何降价）→ floor=currentPrice', () => {
  // 竞品价低于当前价时，仍返回 currentPrice（不允许降价）
  assert.equal(computeResponsePrice(100, 50, 0), 100);
});

test('computeResponsePrice：cap=1（允许跌到 0）→ floor=0，竞品价为正时返回竞品价', () => {
  assert.equal(computeResponsePrice(100, 30, 1), 30);
});

test('makeComputeResponsePriceTool：kind=read、baseRisk=low', () => {
  const tool = makeComputeResponsePriceTool(0.3);
  assert.equal(tool.kind, 'read');
  assert.equal(tool.baseRisk, 'low');
});

test('makeComputeResponsePriceTool：不传 dropCapPct 时用默认 cap', async () => {
  const tool = makeComputeResponsePriceTool(0.3);
  const raw = await tool.handler({ currentPrice: 100, competitorPrice: 50 } as any, undefined as any);
  const out = JSON.parse(raw as string);
  assert.equal(out.cap, 0.3);
  assert.equal(out.responsePrice, 70); // floor=100*0.7=70 > 50
});

test('makeComputeResponsePriceTool：传 dropCapPct 时覆盖默认值', async () => {
  const tool = makeComputeResponsePriceTool(0.3);
  const raw = await tool.handler(
    { currentPrice: 100, competitorPrice: 50, dropCapPct: 0.6 } as any,
    undefined as any,
  );
  const out = JSON.parse(raw as string);
  assert.equal(out.cap, 0.6);
  assert.equal(out.responsePrice, 50); // floor=100*0.4=40 < 50 → 跟进竞品价
});

test('compute_response_price：argsSchema 校验', () => {
  const tool = makeComputeResponsePriceTool(0.3);
  assert.ok(tool.argsSchema.safeParse({ currentPrice: 100, competitorPrice: 50 }).success);
  assert.ok(tool.argsSchema.safeParse({ currentPrice: 100, competitorPrice: 50, dropCapPct: 0.5 }).success);
  assert.ok(!tool.argsSchema.safeParse({ currentPrice: -1, competitorPrice: 50 }).success); // 须为正数
  assert.ok(!tool.argsSchema.safeParse({ currentPrice: 100, competitorPrice: 50, dropCapPct: 1.5 }).success); // 须 [0,1]
  assert.ok(!tool.argsSchema.safeParse({ currentPrice: 100 }).success); // 缺 competitorPrice
});

test('compute_response_price：结构红线——源码不含任何写方法调用字样（handler 连 stores 都拿不到）', () => {
  const __filename = fileURLToPath(import.meta.url);
  const selfDir = path.dirname(__filename);
  const implSource = fs.readFileSync(path.join(selfDir, 'computeResponsePrice.ts'), 'utf-8');
  const writeCallPattern = /\b(setPrice|setStock|adjustStock|fulfillOrder|addOrderNote)\s*\(/;
  assert.ok(!writeCallPattern.test(implSource));
});
