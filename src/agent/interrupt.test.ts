import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveCtrlCAction, isAbortError } from './interrupt.js';

// ── resolveCtrlCAction：双击三态（实现计划 §4.5 / 验收 4）──

test('运行中第一次 Ctrl+C → cancel-run（取消当前指令）', () => {
  const action = resolveCtrlCAction(
    { running: true, lastCtrlCAt: null },
    1000,
    1000,
  );
  assert.equal(action, 'cancel-run');
});

test('运行中即便窗口内有上次记录，仍 cancel-run（运行优先）', () => {
  const action = resolveCtrlCAction(
    { running: true, lastCtrlCAt: 900 },
    1000,
    1000,
  );
  assert.equal(action, 'cancel-run');
});

test('空闲首次 Ctrl+C → warn-exit（提示再按退出）', () => {
  const action = resolveCtrlCAction(
    { running: false, lastCtrlCAt: null },
    1000,
    1000,
  );
  assert.equal(action, 'warn-exit');
});

test('空闲且窗口内再次 Ctrl+C → exit（双击退出）', () => {
  const action = resolveCtrlCAction(
    { running: false, lastCtrlCAt: 500 },
    1200,
    1000,
  );
  assert.equal(action, 'exit');
});

test('空闲但窗口外再次 Ctrl+C → warn-exit（超时重新计窗口）', () => {
  const action = resolveCtrlCAction(
    { running: false, lastCtrlCAt: 100 },
    1200,
    1000,
  );
  assert.equal(action, 'warn-exit');
});

test('边界：恰好等于窗口 → exit（含等号）', () => {
  const action = resolveCtrlCAction(
    { running: false, lastCtrlCAt: 0 },
    1000,
    1000,
  );
  assert.equal(action, 'exit');
});

// ── isAbortError：abort 消歧（实现计划 §4.2）──

test('isAbortError：AbortError name → true', () => {
  const err = new DOMException('Aborted', 'AbortError');
  assert.equal(isAbortError(err), true);
});

test('isAbortError：APIUserAbortError name → true', () => {
  const err = Object.assign(new Error('aborted'), { name: 'APIUserAbortError' });
  assert.equal(isAbortError(err), true);
});

test('isAbortError：普通 Error → false', () => {
  assert.equal(isAbortError(new Error('boom')), false);
});

test('isAbortError：带 status 的 APIError 风格对象 → false', () => {
  const err = Object.assign(new Error('HTTP 429'), { name: 'APIError', status: 429 });
  assert.equal(isAbortError(err), false);
});

test('isAbortError：null / undefined / 字符串 → false', () => {
  assert.equal(isAbortError(null), false);
  assert.equal(isAbortError(undefined), false);
  assert.equal(isAbortError('AbortError'), false);
});
