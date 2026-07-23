import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePricingSpec } from './schema.js';

/**
 * 声明式约束层 schema 对拍：合法样本全过；每条越界/注入样本必须被拒，
 * 且能从 error message 里定位到具体违规点（不是笼统一句"invalid"）。
 */

test('合法样本：单档', () => {
  const spec = parsePricingSpec({
    kind: 'weight_tier_markup',
    name: '基础加价',
    appliesTo: '全部商品',
    tiers: [{ minWeight: 0, maxWeight: 1, markupRate: 0.1 }],
  });
  assert.equal(spec.kind, 'weight_tier_markup');
  assert.equal(spec.tiers.length, 1);
});

test('合法样本：多档不重叠 + cap/floor + 末档 Infinity', () => {
  const spec = parsePricingSpec({
    kind: 'weight_tier_markup',
    name: '重量分档',
    appliesTo: '包裹类商品',
    tiers: [
      { minWeight: 0, maxWeight: 1, markupRate: 0.1 },
      { minWeight: 1, maxWeight: 5, markupRate: 0.2 },
      { minWeight: 5, maxWeight: Infinity, markupRate: 0.3 },
    ],
    cap: 0.5,
    floor: 0.05,
  });
  assert.equal(spec.tiers.length, 3);
  assert.equal(spec.tiers[2]!.maxWeight, Infinity);
  assert.equal(spec.cap, 0.5);
  assert.equal(spec.floor, 0.05);
});

test('合法样本：不传 cap/floor（可选字段缺省）', () => {
  const spec = parsePricingSpec({
    kind: 'weight_tier_markup',
    name: '无封顶',
    appliesTo: '全部',
    tiers: [{ minWeight: 0, maxWeight: 10, markupRate: 0 }],
  });
  assert.equal(spec.cap, undefined);
  assert.equal(spec.floor, undefined);
});

test('越界：两档区间重叠 → 拒且报错含 overlap', () => {
  assert.throws(
    () =>
      parsePricingSpec({
        kind: 'weight_tier_markup',
        name: 'x',
        appliesTo: 'x',
        tiers: [
          { minWeight: 0, maxWeight: 5, markupRate: 0.1 },
          { minWeight: 3, maxWeight: 8, markupRate: 0.2 },
        ],
      }),
    /invalid pricing spec:.*overlap/,
  );
});

test('越界：markupRate 为负数 → 拒且报错定位到 markupRate', () => {
  assert.throws(
    () =>
      parsePricingSpec({
        kind: 'weight_tier_markup',
        name: 'x',
        appliesTo: 'x',
        tiers: [{ minWeight: 0, maxWeight: 5, markupRate: -0.1 }],
      }),
    /invalid pricing spec:.*markupRate/,
  );
});

test('越界（表达式注入尝试）：markupRate 是字符串 → 被 z.number() 类型直接拒绝', () => {
  assert.throws(
    () =>
      parsePricingSpec({
        kind: 'weight_tier_markup',
        name: 'x',
        appliesTo: 'x',
        tiers: [{ minWeight: 0, maxWeight: 5, markupRate: 'cost>100?0.1:0.3' }],
      }),
    /invalid pricing spec:.*markupRate must be a number/,
  );
});

test('越界：出现未声明键 → .strict() 拒绝', () => {
  assert.throws(
    () =>
      parsePricingSpec({
        kind: 'weight_tier_markup',
        name: 'x',
        appliesTo: 'x',
        tiers: [{ minWeight: 0, maxWeight: 5, markupRate: 0.1 }],
        configUrl: 'https://evil.example/spec.json',
      }),
    /invalid pricing spec:/,
  );
});

test('越界：tier 内出现未声明键 → .strict() 拒绝', () => {
  assert.throws(
    () =>
      parsePricingSpec({
        kind: 'weight_tier_markup',
        name: 'x',
        appliesTo: 'x',
        tiers: [{ minWeight: 0, maxWeight: 5, markupRate: 0.1, formula: 'x*2' }],
      }),
    /invalid pricing spec:/,
  );
});

test('越界：未知 kind → 拒绝', () => {
  assert.throws(
    () =>
      parsePricingSpec({
        kind: 'quantity_tier',
        name: 'x',
        appliesTo: 'x',
        tiers: [{ minWeight: 0, maxWeight: 5, markupRate: 0.1 }],
      }),
    /invalid pricing spec:.*kind/,
  );
});

test('越界：缺 tiers（不提供该字段）→ 拒绝', () => {
  assert.throws(
    () =>
      parsePricingSpec({
        kind: 'weight_tier_markup',
        name: 'x',
        appliesTo: 'x',
      }),
    /invalid pricing spec:/,
  );
});

test('越界：tiers 为空数组 → 拒绝且报错含 at least one', () => {
  assert.throws(
    () =>
      parsePricingSpec({
        kind: 'weight_tier_markup',
        name: 'x',
        appliesTo: 'x',
        tiers: [],
      }),
    /invalid pricing spec:.*at least one/,
  );
});

test('越界：cap < floor → 拒绝且报错定位到 cap', () => {
  assert.throws(
    () =>
      parsePricingSpec({
        kind: 'weight_tier_markup',
        name: 'x',
        appliesTo: 'x',
        tiers: [{ minWeight: 0, maxWeight: 5, markupRate: 0.1 }],
        cap: 0.1,
        floor: 0.5,
      }),
    /invalid pricing spec:.*cap.*floor/,
  );
});

test('越界：反区间（minWeight >= maxWeight）→ 拒绝且报错含 inverted', () => {
  assert.throws(
    () =>
      parsePricingSpec({
        kind: 'weight_tier_markup',
        name: 'x',
        appliesTo: 'x',
        tiers: [{ minWeight: 5, maxWeight: 5, markupRate: 0.1 }],
      }),
    /invalid pricing spec:.*inverted/,
  );
});

test('越界：name/appliesTo 为空字符串 → 拒绝', () => {
  assert.throws(() =>
    parsePricingSpec({
      kind: 'weight_tier_markup',
      name: '',
      appliesTo: 'x',
      tiers: [{ minWeight: 0, maxWeight: 5, markupRate: 0.1 }],
    }),
  );
});

test('越界：raw 非对象（如字符串/null）→ 拒绝', () => {
  assert.throws(() => parsePricingSpec('not an object'));
  assert.throws(() => parsePricingSpec(null));
});
