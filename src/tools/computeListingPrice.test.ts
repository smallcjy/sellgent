import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeComputeListingPriceTool } from './computeListingPrice.js';
import type { PricingSpec } from '../constraint/types.js';
import { evaluateSpec } from '../constraint/evaluate.js';

/**
 * compute_listing_price 只读算价工具对拍。
 *
 * 红线覆盖：schema 拒绝公式覆写字段、确定性一致性（与 evaluateSpec 直接对拍）、
 * belowCostHint 场景、未知 specName 报错、工具协议字段（kind/baseRisk/name）、
 * 源码不含任何写方法调用字样。
 */

const sampleSpec: PricingSpec = {
  kind: 'weight_tier_markup',
  name: 'default-markup',
  appliesTo: 'general merchandise',
  tiers: [
    { minWeight: 0, maxWeight: 1, markupRate: 0.1 },
    { minWeight: 1, maxWeight: 100, markupRate: 0.5 },
  ],
  cap: 200,
  sourcePath: '/fixtures/default-markup.json',
};

test('argsSchema：拒绝任何公式覆写字段（.strict() 兜底）', () => {
  const tool = makeComputeListingPriceTool([sampleSpec]);
  const withTiers = tool.argsSchema.safeParse({
    specName: 'default-markup',
    cost: 10,
    weight: 0.5,
    tiers: [{ minWeight: 0, maxWeight: 1, markupRate: 0.9 }],
  });
  assert.equal(withTiers.success, false);

  const withMarkupRate = tool.argsSchema.safeParse({
    specName: 'default-markup',
    cost: 10,
    weight: 0.5,
    markupRate: 0.9,
  });
  assert.equal(withMarkupRate.success, false);

  const withCap = tool.argsSchema.safeParse({
    specName: 'default-markup',
    cost: 10,
    weight: 0.5,
    cap: 9999,
  });
  assert.equal(withCap.success, false);

  // 合法入参（仅三字段）应通过
  const legit = tool.argsSchema.safeParse({ specName: 'default-markup', cost: 10, weight: 0.5 });
  assert.equal(legit.success, true);
});

test('确定性一致性：工具算出的价与直接调 evaluateSpec 一致，且多次调用严格相等', async () => {
  const tool = makeComputeListingPriceTool([sampleSpec]);
  const expected = evaluateSpec(sampleSpec, 10, 0.5);

  const raw1 = await tool.handler({ specName: 'default-markup', cost: 10, weight: 0.5 }, undefined as any);
  const out1 = JSON.parse(raw1 as string);
  assert.equal(out1.price, expected);

  const raw2 = await tool.handler({ specName: 'default-markup', cost: 10, weight: 0.5 }, undefined as any);
  const out2 = JSON.parse(raw2 as string);
  assert.equal(out2.price, out1.price);
  assert.deepEqual(out2, out1);
});

test('belowCostHint：低加价率+低 cap 场景下为 true', async () => {
  const lowCapSpec: PricingSpec = {
    kind: 'weight_tier_markup',
    name: 'low-cap',
    appliesTo: 'clearance',
    tiers: [{ minWeight: 0, maxWeight: 1000, markupRate: 0.05 }],
    cap: 5,
    sourcePath: '/fixtures/low-cap.json',
  };
  const tool = makeComputeListingPriceTool([lowCapSpec]);
  // cost=100 * 1.05 = 105，但 cap=5 → price 被夹到 5，明显 < cost
  const raw = await tool.handler({ specName: 'low-cap', cost: 100, weight: 0.5 }, undefined as any);
  const out = JSON.parse(raw as string);
  assert.equal(out.price, 5);
  assert.equal(out.belowCostHint, true);
});

test('belowCostHint：正常场景下为 false', async () => {
  const tool = makeComputeListingPriceTool([sampleSpec]);
  // cost=10, weight=0.5 → tier markupRate=0.1 → price=11 > cost
  const raw = await tool.handler({ specName: 'default-markup', cost: 10, weight: 0.5 }, undefined as any);
  const out = JSON.parse(raw as string);
  assert.equal(out.price, 11);
  assert.equal(out.belowCostHint, false);
});

test('未知 specName：抛错且 message 含 specName / "Unknown pricing spec"', async () => {
  const tool = makeComputeListingPriceTool([sampleSpec]);
  await assert.rejects(
    () => tool.handler({ specName: 'does-not-exist', cost: 10, weight: 0.5 }, undefined as any),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Unknown pricing spec/);
      assert.match(err.message, /does-not-exist/);
      return true;
    },
  );
});

test('工具协议字段完整性：kind/baseRisk/name', () => {
  const tool = makeComputeListingPriceTool([sampleSpec]);
  assert.equal(tool.kind, 'read');
  assert.equal(tool.baseRisk, 'low');
  assert.equal(tool.name, 'compute_listing_price');
});

test('结构红线：源码不含任何写方法调用字样', () => {
  const __filename = fileURLToPath(import.meta.url);
  const selfDir = path.dirname(__filename);
  const implSource = fs.readFileSync(path.join(selfDir, 'computeListingPrice.ts'), 'utf-8');
  const writeCallPattern = /\b(setPrice|setStock|adjustStock|fulfillOrder|addOrderNote)\s*\(/;
  assert.ok(!writeCallPattern.test(implSource));
});
