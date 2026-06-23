import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyHttpStatus,
  classifyBusinessCode,
  classifyThrown,
} from './errors.js';

/**
 * ERP 错误分类单测（验收 4 / NF-2.x）：路线 §6.5 建议表逐码归类正确，
 * message 脱敏后无凭证 / body，rate_limited 带 retryAfterSec，1400+ 归 unknown。
 */

test('classifyHttpStatus：801 → rate_limited（带 retryAfterSec）', () => {
  const c = classifyHttpStatus(801, 30);
  assert.equal(c.kind, 'rate_limited');
  assert.equal(c.retryAfterSec, 30);
});

test('classifyHttpStatus：901/902/5xx → retryable', () => {
  assert.equal(classifyHttpStatus(901).kind, 'retryable');
  assert.equal(classifyHttpStatus(902).kind, 'retryable');
  assert.equal(classifyHttpStatus(500).kind, 'retryable');
  assert.equal(classifyHttpStatus(502).kind, 'retryable');
});

test('classifyHttpStatus：408 / 503 → auth', () => {
  assert.equal(classifyHttpStatus(408).kind, 'auth');
  assert.equal(classifyHttpStatus(503).kind, 'auth');
});

test('classifyHttpStatus：405/406/409/807/1005/1006 → invalid_request', () => {
  for (const s of [405, 406, 409, 807, 1005, 1006]) {
    assert.equal(classifyHttpStatus(s).kind, 'invalid_request', `status ${s}`);
  }
});

test('classifyHttpStatus：1400+ → unknown，不还原内部码', () => {
  const c = classifyHttpStatus(1401);
  assert.equal(c.kind, 'unknown');
  // 只归类、不还原（外部码−1400=1）：message 仅含外部码 1401，不出现还原后的内部码语义。
  assert.match(c.message, /1401/);
  assert.ok(!/internal|内部码/i.test(c.message));
});

test('classifyHttpStatus：未识别状态 → unknown', () => {
  assert.equal(classifyHttpStatus(418).kind, 'unknown');
});

test('classifyBusinessCode：code!=0 → unknown，脱敏提示', () => {
  const c = classifyBusinessCode(1401);
  assert.equal(c.kind, 'unknown');
  assert.match(c.message, /1401/);
});

test('classifyThrown：网络层异常 → retryable，message 脱敏', () => {
  const c = classifyThrown(new TypeError('fetch failed to https://erp'));
  assert.equal(c.kind, 'retryable');
  // safeMessage 只取 .message，不序列化对象。
  assert.equal(c.message, 'fetch failed to https://erp');
});

test('分类 message 绝不含凭证 / 签名串（不变量 4）', () => {
  // 即便底层错误对象携带 secret，safeMessage 也只取 message 文本。
  const err = Object.assign(new Error('boom'), {
    secret: 'super-secret',
    headers: { authorization: 'super-secret' },
  });
  const c = classifyThrown(err);
  assert.ok(!c.message.includes('super-secret'));
  assert.ok(!JSON.stringify(c).includes('super-secret'));
});
