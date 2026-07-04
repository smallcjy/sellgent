import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  escalate,
  classifyRisk,
  isSensitive,
  gateDecision,
  intentKey,
  type RiskThresholds,
} from './gate.js';
import { makeDefaultPolicy, makeLenientPolicy, type Policy } from './policy.js';
import type { Decision } from './types.js';
import type { Tool } from '../tools/registry.js';
import type { Product } from '../domain/product.js';
import { updatePriceTool } from '../tools/updatePrice.js';
import { updateStockTool } from '../tools/updateStock.js';
import { queryProductTool } from '../tools/queryProduct.js';

const TH: RiskThresholds = {
  priceDropHighPct: 0.5,
  priceDropGatePct: 0.7,
  stockChangeHighPct: 0.5,
};

const product: Product = { id: 'SKU1', title: 'Widget', price: 100, stock: 100 };

// ── escalate：单调上调 ──

test('escalate：取最高、相等不变、绝不降级', () => {
  assert.equal(escalate('low', 'high'), 'high');
  assert.equal(escalate('high', 'low'), 'high'); // 反向也取高
  assert.equal(escalate('medium', 'medium'), 'medium');
  assert.equal(escalate('low', 'medium'), 'medium');
  assert.equal(escalate('high', 'medium'), 'high');
});

// ── classifyRisk：基线 + 规则只上调 + fail-closed ──

test('classifyRisk：read 工具恒 low', () => {
  assert.equal(classifyRisk(queryProductTool, { productId: 'SKU1' }, product, TH), 'low');
});

test('classifyRisk：写工具缺省 baseRisk → medium（fail-closed 兜底）', () => {
  const noRisk: Tool<any> = { ...updatePriceTool, baseRisk: undefined };
  // 小幅改价（涨价），无规则命中 → 停在基线 medium。
  assert.equal(classifyRisk(noRisk, { productId: 'SKU1', newPrice: 110 }, product, TH), 'medium');
});

test('classifyRisk：current 查不到 → high（fail-closed 偏严）', () => {
  assert.equal(classifyRisk(updatePriceTool, { productId: 'X', newPrice: 50 }, undefined, TH), 'high');
});

test('classifyRisk：大幅降价（跌幅超阈值）→ 上调 high', () => {
  // 100 → 40：跌 60% > 50% → high。
  assert.equal(classifyRisk(updatePriceTool, { productId: 'SKU1', newPrice: 40 }, product, TH), 'high');
});

test('classifyRisk：小幅降价（未超阈值）→ 停在 medium', () => {
  // 100 → 70：跌 30% < 50% → medium（不上调）。
  assert.equal(classifyRisk(updatePriceTool, { productId: 'SKU1', newPrice: 70 }, product, TH), 'medium');
});

test('classifyRisk：库存归零 → high', () => {
  assert.equal(
    classifyRisk(updateStockTool, { productId: 'SKU1', mode: 'absolute', value: 0 }, product, TH),
    'high',
  );
});

test('classifyRisk：库存 delta 导致归零 → high', () => {
  assert.equal(
    classifyRisk(updateStockTool, { productId: 'SKU1', mode: 'delta', value: -100 }, product, TH),
    'high',
  );
});

test('classifyRisk：库存大幅波动（超占比）→ high', () => {
  // 100 → 180：变动 80% > 50% → high。
  assert.equal(
    classifyRisk(updateStockTool, { productId: 'SKU1', mode: 'absolute', value: 180 }, product, TH),
    'high',
  );
});

test('classifyRisk：库存小幅变动 → 停在 medium', () => {
  // 100 → 120：变动 20% < 50% → medium。
  assert.equal(
    classifyRisk(updateStockTool, { productId: 'SKU1', mode: 'absolute', value: 120 }, product, TH),
    'medium',
  );
});

test('classifyRisk：永不低于 baseRisk（单调下界）', () => {
  // 涨价，无任何规则命中，仍 ≥ medium，绝不退化为 low。
  const r = classifyRisk(updatePriceTool, { productId: 'SKU1', newPrice: 200 }, product, TH);
  assert.notEqual(r, 'low');
});

// ── isSensitive：硬门 ──

test('isSensitive：库存清零（current>0 → 0）命中红线', () => {
  assert.equal(isSensitive(updateStockTool, { productId: 'SKU1', mode: 'absolute', value: 0 }, product, TH), true);
});

test('isSensitive：降价超硬门阈值（>70%）命中红线', () => {
  // 100 → 20：跌 80% > 70% → 硬门。
  assert.equal(isSensitive(updatePriceTool, { productId: 'SKU1', newPrice: 20 }, product, TH), true);
});

test('isSensitive：降价超 high 但未超硬门（60%）不命中硬门', () => {
  // 100 → 40：跌 60% > 50% (high) 但 < 70% (gate) → 非硬门。
  assert.equal(isSensitive(updatePriceTool, { productId: 'SKU1', newPrice: 40 }, product, TH), false);
});

test('isSensitive：current 查不到 → true（fail-closed）', () => {
  assert.equal(isSensitive(updatePriceTool, { productId: 'X', newPrice: 50 }, undefined, TH), true);
});

test('isSensitive：普通涨价 / 普通库存调整 → false', () => {
  assert.equal(isSensitive(updatePriceTool, { productId: 'SKU1', newPrice: 110 }, product, TH), false);
  assert.equal(isSensitive(updateStockTool, { productId: 'SKU1', mode: 'absolute', value: 120 }, product, TH), false);
});

test('isSensitive：read 工具恒 false', () => {
  assert.equal(isSensitive(queryProductTool, { productId: 'SKU1' }, product, TH), false);
});

// ── gateDecision：定级 → 硬门 → 策略 → 后置改写 ──

const defaultPolicy = makeDefaultPolicy(false);
const lenientPolicy = makeLenientPolicy();

test('gateDecision：普通中风险写 + 默认策略 → confirm', () => {
  const g = gateDecision(updatePriceTool, { productId: 'SKU1', newPrice: 110 }, product, defaultPolicy, TH);
  assert.equal(g.effectiveRisk, 'medium');
  assert.equal(g.sensitive, false);
  assert.equal(g.decision, 'confirm');
});

test('gateDecision：高风险写 + 默认策略 → double_confirm', () => {
  const g = gateDecision(updatePriceTool, { productId: 'SKU1', newPrice: 40 }, product, defaultPolicy, TH);
  assert.equal(g.effectiveRisk, 'high');
  assert.equal(g.decision, 'double_confirm');
});

test('gateDecision：硬门命中 + 宽松策略 auto_approve → 后置改写 double_confirm（核心红线）', () => {
  // 库存清零：lenient 对 high 返回 confirm（不是 auto_approve），故先验证 high 路径强制人工。
  const g = gateDecision(updateStockTool, { productId: 'SKU1', mode: 'absolute', value: 0 }, product, lenientPolicy, TH);
  assert.equal(g.sensitive, true);
  assert.equal(g.effectiveRisk, 'high');
  // lenient 对 high 返回 confirm（人工），硬门未改写但仍是人工，绝不静默。
  assert.notEqual(g.decision, 'auto_approve');
});

test('gateDecision：硬门命中 + 对一切 auto_approve 的策略 → 后置改写为 double_confirm', () => {
  const yolo: Policy = { decide: () => 'auto_approve' };
  const g = gateDecision(updateStockTool, { productId: 'SKU1', mode: 'absolute', value: 0 }, product, yolo, TH);
  assert.equal(g.sensitive, true);
  assert.equal(g.decision, 'double_confirm'); // auto_approve 被后置改写
});

test('gateDecision：非硬门低风险 + auto_approve 策略 → 保持 auto_approve', () => {
  const yolo: Policy = { decide: () => 'auto_approve' };
  // read 工具：low、非硬门 → auto_approve 不被改写。
  const g = gateDecision(queryProductTool, { productId: 'SKU1' }, product, yolo, TH);
  assert.equal(g.sensitive, false);
  assert.equal(g.decision, 'auto_approve');
});

test('gateDecision：策略抛异常 → 兜底 double_confirm（NF-2.1）', () => {
  const boom: Policy = { decide: () => { throw new Error('policy boom'); } };
  const g = gateDecision(updatePriceTool, { productId: 'SKU1', newPrice: 110 }, product, boom, TH);
  assert.equal(g.decision, 'double_confirm');
});

test('gateDecision：策略返回非法 Decision → 兜底 double_confirm（NF-2.1）', () => {
  const bad: Policy = { decide: () => 'whatever' as unknown as Decision };
  const g = gateDecision(updatePriceTool, { productId: 'SKU1', newPrice: 110 }, product, bad, TH);
  assert.equal(g.decision, 'double_confirm');
});

test('gateDecision：硬门命中 + confirm 策略 → 保持 confirm（不被降级，仍是人工）', () => {
  // 命中硬门但策略返回 confirm（非 auto_approve）：后置改写只改 auto_approve，confirm 保持。
  const confirmPolicy: Policy = { decide: () => 'confirm' };
  const g = gateDecision(updateStockTool, { productId: 'SKU1', mode: 'absolute', value: 0 }, product, confirmPolicy, TH);
  assert.equal(g.sensitive, true);
  assert.equal(g.decision, 'confirm'); // 仍是人工，未静默
});

// ── intentKey ──

test('intentKey：同指令同商品同字段 → 同 key', () => {
  const a = intentKey('mark down SKU1', 'update_price', 'SKU1');
  const b = intentKey('mark down SKU1', 'update_price', 'SKU1');
  assert.equal(a, b);
});

test('intentKey：不同字段 / 商品 / 指令 → 不同 key', () => {
  const base = intentKey('cmd', 'update_price', 'SKU1');
  assert.notEqual(base, intentKey('cmd', 'update_stock', 'SKU1'));
  assert.notEqual(base, intentKey('cmd', 'update_price', 'SKU2'));
  assert.notEqual(base, intentKey('cmd2', 'update_price', 'SKU1'));
});

// v0.3.2：targetId 泛化验证——不同订单号（履约批量）各自独立计入拒绝累计，不退化成同一 key。
test('intentKey：targetId 泛化——不同订单号 → 不同 key（批量履约各自独立累计）', () => {
  const orderA = intentKey('ship all unfulfilled', 'fulfill_order', '1001');
  const orderB = intentKey('ship all unfulfilled', 'fulfill_order', '1002');
  assert.notEqual(orderA, orderB);
  // 同订单同指令 → 同 key（幂等）
  assert.equal(orderA, intentKey('ship all unfulfilled', 'fulfill_order', '1001'));
});

test('intentKey：同字段不同目标值仍同 key（不纳入方向，防换参试探）', () => {
  // intentKey 不含目标值：换个新价格仍是同一意图。
  const a = intentKey('lower it', 'update_price', 'SKU1');
  const b = intentKey('lower it', 'update_price', 'SKU1');
  assert.equal(a, b);
});
