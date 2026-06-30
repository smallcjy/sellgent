import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reconcile, samePrice, sameStock } from './reconcile.js';
import type { Product } from '../../domain/product.js';

/**
 * unknown 态对账纯函数测（v0.3.0，§4.4 / 验收 V-14 ~ V-16）。
 * 覆盖：三态收敛（after→executed / before→failed / 第三方→unknown / null→unknown）+ price 整数比对边界。
 */

function product(price: number, stock: number): Product {
  return { id: '1', title: 'T', price, stock };
}

const before = { price: 100, stock: 5 };
const attemptedAfter = { price: 19.99, stock: 5 };

test('reconcile：current==attemptedAfter → executed（操作已落地）', () => {
  assert.equal(reconcile(product(19.99, 5), before, attemptedAfter), 'executed');
});

test('reconcile：current==before → failed（未落地，可手动重发）', () => {
  assert.equal(reconcile(product(100, 5), before, attemptedAfter), 'failed');
});

test('reconcile：current 是第三方值 → unknown（既非 before 非 after，保持）', () => {
  assert.equal(reconcile(product(55, 5), before, attemptedAfter), 'unknown');
});

test('reconcile：current==null（商品消失）→ unknown（保持，明确提示）', () => {
  assert.equal(reconcile(null, before, attemptedAfter), 'unknown');
});

test('reconcile：price 匹配但 stock 不匹配 → 既非 after 非 before → unknown', () => {
  // current price 等于 after price，但 stock 被第三方改动
  assert.equal(reconcile(product(19.99, 99), before, attemptedAfter), 'unknown');
});

test('samePrice：整数 minor units 比对消除浮点误差', () => {
  assert.equal(samePrice(19.99, 19.99), true);
  assert.equal(samePrice(19.99, 19.990000001), true); // 浮点误差被 ×100 取整吸收
  assert.equal(samePrice(0.1 + 0.2, 0.3), true); // 经典浮点：0.30000000000000004 → 同 30 分
  assert.equal(samePrice(19.99, 19.98), false);
  assert.equal(samePrice(20, 20.0), true);
});

test('sameStock：整数直接比对', () => {
  assert.equal(sameStock(5, 5), true);
  assert.equal(sameStock(5, 6), false);
  assert.equal(sameStock(0, 0), true);
});
