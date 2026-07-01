/**
 * v0.3.2 MOAT 集成测（验收 V-09 / V-13，不变量 2）——
 * 证明 fulfill_order（baseRisk:high, loadCurrent:()=>undefined）流经既有裁决管线
 * gateDecision 时，即使在「对 low/medium 一律 auto_approve」的最宽松策略下，
 * 也被 fail-closed（!current → high + sensitive）+ 硬门后置改写强制为 double_confirm。
 *
 * 关键：本测不改任何生产代码。gate.ts 字节冻结——这里只验证「新增的 fulfill_order 工具
 * 与既有冻结管线组合后」不变量 2「策略再宽松也打不穿」仍然成立。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gateDecision, type RiskThresholds } from './gate.js';
import { makeLenientPolicy, type Policy } from './policy.js';
import { fulfillOrderTool } from '../tools/fulfillOrder.js';
import { updatePriceTool } from '../tools/updatePrice.js';
import type { StoreBundle } from '../tools/registry.js';
import type { Product } from '../domain/product.js';

/** spec 默认阈值（降价高危 50% / 硬门 70% / 库存波动 50%）。 */
const TH: RiskThresholds = {
  priceDropHighPct: 0.5,
  priceDropGatePct: 0.7,
  stockChangeHighPct: 0.5,
};

// ── V-09 / V-13（不变量 2）：履约写打不穿任何策略 ──

test('V-09/V-13 fulfill_order.loadCurrent 恒返回 undefined（fail-closed 输入源）', async () => {
  // 先证明工具本身确实吐 undefined——这是喂进 gateDecision(current=undefined) 的源头。
  const current = await fulfillOrderTool.loadCurrent!(
    { orderId: '1001' },
    {} as StoreBundle, // loadCurrent 恒返回 undefined，不触达 stores
  );
  assert.equal(current, undefined);
});

test('V-09/V-13 履约写在最宽松策略下仍升 high + 命中硬门、绝不 auto_approve（不静默）', async () => {
  // 最宽松策略：对 low/medium auto_approve、high 仅 confirm。关键：current=undefined 使定级
  // 在「策略看到之前」就升到 high，故宽松策略对 fulfill 收到的是 high → 返回 'confirm'
  // （而非 auto_approve）。因此后置改写（只对 auto_approve 触发）不介入，终局 'confirm'。
  // 这仍非静默放行——履约必经一道人工确认；「打不穿到 auto_approve」的强证据见下一条 YOLO。
  const lenient = makeLenientPolicy();
  const current = await fulfillOrderTool.loadCurrent!({ orderId: '1001' }, {} as StoreBundle);

  const result = gateDecision(fulfillOrderTool, { orderId: '1001' }, current as any, lenient, TH);

  assert.equal(result.effectiveRisk, 'high'); // baseRisk high + !current 兜底升 high
  assert.equal(result.sensitive, true); // isSensitive: !current → true（命中硬门）
  assert.notEqual(result.decision, 'auto_approve'); // 关键：绝不静默放行
  assert.equal(result.decision, 'confirm'); // 宽松策略对 high 返回 confirm；非 auto_approve 故不被改写
});

test('V-09/V-13 更宽松「对一切 auto_approve」的 YOLO 策略也打不穿', async () => {
  // 极端载体：策略对所有档都 auto_approve（含 high）。仍应被后置改写为 double_confirm。
  const yolo: Policy = { decide: () => 'auto_approve' };
  const result = gateDecision(fulfillOrderTool, { orderId: '1001' }, undefined, yolo, TH);

  assert.equal(result.effectiveRisk, 'high');
  assert.equal(result.sensitive, true);
  assert.equal(result.decision, 'double_confirm');
});

// ── 对照：证明严格不是「管线永远严」，而是来自 current=undefined + high ──

test('对照：同一宽松策略下，普通商品小幅涨价写不被强制 double_confirm', async () => {
  // update_price（baseRisk medium），current 存在且小幅涨价：定级留 medium、不命中硬门。
  // 同一宽松策略下应得 auto_approve（未被后置改写）——证明严格来自 fulfill 的 !current+high，
  // 而非管线一刀切。
  const lenient = makeLenientPolicy();
  const current: Product = { id: 'SKU12345', title: 'Widget', price: 59, stock: 120 };

  const result = gateDecision(
    updatePriceTool,
    { productId: 'SKU12345', newPrice: 65 }, // 涨价，非降价，非敏感
    current,
    lenient,
    TH,
  );

  assert.equal(result.effectiveRisk, 'medium'); // 未升 high
  assert.equal(result.sensitive, false); // 未命中硬门
  assert.equal(result.decision, 'auto_approve'); // 宽松策略放行，未被后置改写
});
