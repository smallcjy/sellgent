import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { evaluate, evaluateSpec, InputDomainError } from './evaluate.js';
import type { PricingSpec } from './types.js';

/**
 * 声明式约束层求值器对拍：确定性 / 分档边界 / 非法输入必抛错 / 结构隔离（源码级 grep）/ kind 分发。
 */

const baseSpec: PricingSpec = {
  kind: 'weight_tier_markup',
  name: 'test-spec',
  appliesTo: 'test',
  tiers: [
    { minWeight: 0, maxWeight: 1, markupRate: 0.1 },
    { minWeight: 1, maxWeight: 5, markupRate: 0.2 },
    { minWeight: 5, maxWeight: 10, markupRate: 0.3 },
  ],
  sourcePath: '/fake/path.json',
};

test('确定性：固定输入多次调用返回严格相等', () => {
  const r1 = evaluate(baseSpec, 100, 3);
  const r2 = evaluate(baseSpec, 100, 3);
  const r3 = evaluate(baseSpec, 100, 3);
  assert.strictEqual(r1, r2);
  assert.strictEqual(r2, r3);
});

test('分档：档内取值算出正确价', () => {
  // weight=3 落 [1,5) 档，markupRate=0.2 → price = 100*1.2 = 120
  assert.strictEqual(evaluate(baseSpec, 100, 3), 120);
});

test('分档边界：weight 恰等于 minWeight 落入该档（区间 [min, max)）', () => {
  // weight=1 恰是第二档下界，应落第二档（0.2），不落第一档（0.1）
  assert.strictEqual(evaluate(baseSpec, 100, 1), 120);
});

test('分档边界：weight 超出所有档最大上界 → 落最后一档，不抛错', () => {
  // weight=999 超过最后一档 maxWeight=10 → 兜底落最后一档 markupRate=0.3
  const result = evaluate(baseSpec, 100, 999);
  assert.strictEqual(result, 130);
  assert.ok(Number.isFinite(result));
});

test('cap 生效：价格被封顶', () => {
  const spec: PricingSpec = { ...baseSpec, cap: 110 };
  // weight=3 → 未封顶价=120，cap=110 → 结果应为 110
  assert.strictEqual(evaluate(spec, 100, 3), 110);
});

test('floor 生效：价格被保底', () => {
  const spec: PricingSpec = { ...baseSpec, floor: 150 };
  // weight=3 → 未保底价=120，floor=150 → 结果应为 150
  assert.strictEqual(evaluate(spec, 100, 3), 150);
});

test('边界输入：weight=0 是合法边界，正常返回', () => {
  const result = evaluate(baseSpec, 100, 0);
  // 落第一档 markupRate=0.1 → 100*1.1，用近似比较规避浮点误差（110.00000000000001）
  assert.ok(Math.abs(result - 110) < 1e-9);
  assert.ok(Number.isFinite(result));
});

test('非法输入：cost 为负数 → 抛 InputDomainError', () => {
  assert.throws(() => evaluate(baseSpec, -1, 3), InputDomainError);
});

test('非法输入：weight 为负数 → 抛 InputDomainError', () => {
  assert.throws(() => evaluate(baseSpec, 100, -1), InputDomainError);
});

test('非法输入：weight 为 NaN → 抛 InputDomainError', () => {
  assert.throws(() => evaluate(baseSpec, 100, NaN), InputDomainError);
});

test('非法输入：weight 为 Infinity → 抛 InputDomainError', () => {
  assert.throws(() => evaluate(baseSpec, 100, Infinity), InputDomainError);
});

test('非法输入：cost 为 NaN → 抛 InputDomainError', () => {
  assert.throws(() => evaluate(baseSpec, NaN, 3), InputDomainError);
});

test('非法输入路径必抛错，且 message 形如 invalid input: cost=... weight=...', () => {
  try {
    evaluate(baseSpec, -5, NaN);
    assert.fail('应抛出 InputDomainError');
  } catch (err) {
    assert.ok(err instanceof InputDomainError);
    assert.match((err as Error).message, /^invalid input: cost=-5 weight=NaN$/);
  }
});

test('合法输入路径必返回 Number.isFinite 的数值，绝不返回 NaN/undefined', () => {
  const result = evaluate(baseSpec, 100, 3);
  assert.strictEqual(typeof result, 'number');
  assert.ok(Number.isFinite(result));
});

test('结构隔离：源码不包含 process.env / fetch( / fs. / store. / stores.', () => {
  const __filename = fileURLToPath(import.meta.url);
  const selfDir = path.dirname(__filename);
  const implSource = readFileSync(path.join(selfDir, 'evaluate.ts'), 'utf-8');
  assert.ok(!implSource.includes('process.env'));
  assert.ok(!implSource.includes('fetch('));
  assert.ok(!implSource.includes('fs.'));
  assert.ok(!implSource.includes('store.'));
  assert.ok(!implSource.includes('stores.'));
});

test('kind 分发：evaluateSpec 对已注册 kind 正常工作', () => {
  const result = evaluateSpec(baseSpec, 100, 3);
  assert.strictEqual(result, 120);
});

test('kind 分发：未注册 kind → evaluateSpec 抛错', () => {
  const badSpec = { ...baseSpec, kind: 'unknown_kind' } as unknown as PricingSpec;
  assert.throws(() => evaluateSpec(badSpec, 100, 3), /no evaluator for kind/);
});
