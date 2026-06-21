import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeDefaultPolicy, makeLenientPolicy } from './policy.js';
import type { PolicyContext } from './types.js';

function ctx(
  effectiveRisk: PolicyContext['effectiveRisk'],
  isSensitive = false,
): PolicyContext {
  return { toolName: 'update_price', args: {}, effectiveRisk, isSensitive };
}

// ── 默认策略（保守）──

test('默认策略 lowAutoApprove=false：low → confirm', () => {
  const p = makeDefaultPolicy(false);
  assert.equal(p.decide(ctx('low')), 'confirm');
});

test('默认策略 lowAutoApprove=true：low → auto_approve', () => {
  const p = makeDefaultPolicy(true);
  assert.equal(p.decide(ctx('low')), 'auto_approve');
});

test('默认策略：medium → confirm（等价 v0.0.1 单 y/N）', () => {
  assert.equal(makeDefaultPolicy(false).decide(ctx('medium')), 'confirm');
  assert.equal(makeDefaultPolicy(true).decide(ctx('medium')), 'confirm');
});

test('默认策略：high → double_confirm', () => {
  assert.equal(makeDefaultPolicy(false).decide(ctx('high')), 'double_confirm');
  assert.equal(makeDefaultPolicy(true).decide(ctx('high')), 'double_confirm');
});

// ── 宽松策略（受信环境）──

test('宽松策略：low / medium → auto_approve，high → confirm', () => {
  const p = makeLenientPolicy();
  assert.equal(p.decide(ctx('low')), 'auto_approve');
  assert.equal(p.decide(ctx('medium')), 'auto_approve');
  assert.equal(p.decide(ctx('high')), 'confirm');
});

test('策略是纯函数：同输入同输出、无副作用', () => {
  const p = makeDefaultPolicy(false);
  const c = ctx('high');
  assert.equal(p.decide(c), p.decide(c));
});
