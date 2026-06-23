import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveIdempotencyKey } from './idempotency.js';

/**
 * 幂等键纯函数单测（验收 5 / NF-1.3）：同入参键稳定、不同目标值键不同、
 * 不依赖时间 / 随机、键不含 Secret 明文。
 */

test('同入参键稳定（确定性）—— 重发同键', () => {
  const a = deriveIdempotencyKey('SKU-1', 'price', 25);
  const b = deriveIdempotencyKey('SKU-1', 'price', 25);
  assert.equal(a, b);
});

test('不同目标值 → 键不同', () => {
  const a = deriveIdempotencyKey('SKU-1', 'price', 25);
  const b = deriveIdempotencyKey('SKU-1', 'price', 26);
  assert.notEqual(a, b);
});

test('不同商品 → 键不同', () => {
  const a = deriveIdempotencyKey('SKU-1', 'price', 25);
  const b = deriveIdempotencyKey('SKU-2', 'price', 25);
  assert.notEqual(a, b);
});

test('不同操作类型 → 键不同（同值的 price 与 stock 不撞）', () => {
  const a = deriveIdempotencyKey('SKU-1', 'price', 25);
  const b = deriveIdempotencyKey('SKU-1', 'stock', 25);
  assert.notEqual(a, b);
});

test('不依赖时间 / 随机：跨时刻调用键恒相同', async () => {
  const a = deriveIdempotencyKey('SKU-1', 'stock', 100);
  await new Promise((r) => setTimeout(r, 5));
  const b = deriveIdempotencyKey('SKU-1', 'stock', 100);
  assert.equal(a, b);
});

test('键不含 Secret / 商品明文之外的敏感信息（仅 16 进制摘要）', () => {
  const key = deriveIdempotencyKey('SKU-1', 'price', 25);
  assert.match(key, /^[0-9a-f]{32}$/); // 纯 16 进制摘要，不回显入参
  assert.ok(!key.includes('SKU-1'));
});
