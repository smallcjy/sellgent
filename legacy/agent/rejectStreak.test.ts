import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RejectStreak } from './rejectStreak.js';

test('bump：累加并返回新计数', () => {
  const rs = new RejectStreak(2);
  assert.equal(rs.bump('k'), 1);
  assert.equal(rs.bump('k'), 2);
  assert.equal(rs.bump('k'), 3);
});

test('bump：不同 key 各自独立累计', () => {
  const rs = new RejectStreak(2);
  assert.equal(rs.bump('a'), 1);
  assert.equal(rs.bump('b'), 1);
  assert.equal(rs.bump('a'), 2);
});

test('shouldFallback：阈值边界（threshold-1 不触发、threshold 触发）', () => {
  const rs = new RejectStreak(2);
  assert.equal(rs.shouldFallback('k'), false); // 0
  rs.bump('k'); // 1
  assert.equal(rs.shouldFallback('k'), false); // 1 < 2
  rs.bump('k'); // 2
  assert.equal(rs.shouldFallback('k'), true); // 2 >= 2
});

test('reset：清零连续计数（放行打断累计链）', () => {
  const rs = new RejectStreak(2);
  rs.bump('k');
  rs.bump('k');
  assert.equal(rs.shouldFallback('k'), true);
  rs.reset('k');
  assert.equal(rs.shouldFallback('k'), false);
  assert.equal(rs.bump('k'), 1); // 重新从 1 开始
});

test('阈值=1：单次拒绝即回退', () => {
  const rs = new RejectStreak(1);
  rs.bump('k');
  assert.equal(rs.shouldFallback('k'), true);
});
