import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UnknownWriteError, type WriteOutcome } from './writeOutcome.js';

/**
 * 平台中性三态类型轻量测（v0.2.1 §4.1）。主要行为由 hupun / shopify 错误测覆盖；
 * 此处只钉死搬家后的两条不变量：UnknownWriteError 是真 Error 子类（instanceof 判定可用，
 * 不变量 3 记录点依赖它）、WriteOutcome 三态形状不漂移。
 */

test('UnknownWriteError 是 Error 子类（performWrite / applyRollback 据 instanceof 记 unknown）', () => {
  const e = new UnknownWriteError('write sent but response not received');
  assert.ok(e instanceof Error);
  assert.ok(e instanceof UnknownWriteError);
  assert.equal(e.name, 'UnknownWriteError');
  assert.equal(e.message, 'write sent but response not received');
});

test('WriteOutcome 三态形状（executed / failed / unknown）', () => {
  const executed: WriteOutcome = { status: 'executed' };
  const failed: WriteOutcome = { status: 'failed', reason: 'rejected' };
  const unknown: WriteOutcome = { status: 'unknown', reason: 'effect unknown' };
  assert.equal(executed.status, 'executed');
  assert.equal(failed.reason, 'rejected');
  assert.equal(unknown.reason, 'effect unknown');
});
