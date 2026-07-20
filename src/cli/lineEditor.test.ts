import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  emptyLine,
  insert,
  backspace,
  del,
  left,
  right,
  home,
  end,
  killToStart,
  setLine,
  windowView,
  InputHistory,
} from './lineEditor.js';

test('insert：在光标处插入并右移光标', () => {
  let s = emptyLine();
  s = insert(s, 'a');
  s = insert(s, 'b');
  s = insert(s, 'c');
  assert.equal(s.buffer, 'abc');
  assert.equal(s.cursor, 3);
});

test('insert：光标在中间时插入到中间', () => {
  let s = setLine('ac');
  s = left(s); // cursor at 1
  s = insert(s, 'b');
  assert.equal(s.buffer, 'abc');
  assert.equal(s.cursor, 2);
});

test('insert：空串不改变状态', () => {
  const s = setLine('abc');
  assert.deepEqual(insert(s, ''), s);
});

test('backspace：删光标左侧字符', () => {
  let s = setLine('abc');
  s = backspace(s);
  assert.equal(s.buffer, 'ab');
  assert.equal(s.cursor, 2);
});

test('backspace：行首无操作', () => {
  const s = { buffer: 'abc', cursor: 0 };
  assert.deepEqual(backspace(s), s);
});

test('del：删光标右侧字符', () => {
  const s = del({ buffer: 'abc', cursor: 0 });
  assert.equal(s.buffer, 'bc');
  assert.equal(s.cursor, 0);
});

test('del：行尾无操作', () => {
  const s = setLine('abc');
  assert.deepEqual(del(s), s);
});

test('left / right：夹紧在 [0, length]', () => {
  let s = emptyLine();
  s = left(s);
  assert.equal(s.cursor, 0);
  s = setLine('ab');
  s = right(s);
  assert.equal(s.cursor, 2);
});

test('home / end：跳到行首 / 行尾', () => {
  let s = setLine('abc');
  s = home(s);
  assert.equal(s.cursor, 0);
  s = end(s);
  assert.equal(s.cursor, 3);
});

test('killToStart：从光标删到行首', () => {
  let s = setLine('hello');
  s = left(s); // cursor 4
  s = left(s); // cursor 3
  s = killToStart(s);
  assert.equal(s.buffer, 'lo');
  assert.equal(s.cursor, 0);
});

test('windowView：短文本不滚动', () => {
  const v = windowView('abc', 2, 10);
  assert.equal(v.text, 'abc');
  assert.equal(v.cursorCol, 2);
  assert.equal(v.start, 0);
});

test('windowView：长文本滚动且光标可见', () => {
  const buffer = 'abcdefghijklmnop'; // 16 chars
  const v = windowView(buffer, 15, 6);
  // 光标在末尾，窗口应含最后 6 字符
  assert.equal(v.text.length, 6);
  assert.ok(v.cursorCol >= 0 && v.cursorCol <= 6);
  assert.equal(v.text[v.cursorCol - 1] ?? buffer[15], buffer[14]);
});

test('windowView：width 至少为 1', () => {
  const v = windowView('abc', 1, 0);
  assert.ok(v.text.length >= 1);
});

// ── InputHistory ──

test('InputHistory：↑ 召回最新，↓ 回到草稿', () => {
  const h = new InputHistory();
  h.load(['newest', 'older']); // index 0 = 最新
  assert.equal(h.prev('draft'), 'newest');
  assert.equal(h.prev('newest'), 'older');
  assert.equal(h.prev('older'), 'older'); // 到最旧停住
  assert.equal(h.next('older'), 'newest');
  assert.equal(h.next('newest'), 'draft'); // 回到暂存草稿
  assert.equal(h.next('draft'), 'draft'); // 已在草稿态
});

test('InputHistory：空历史 ↑ 返回原文', () => {
  const h = new InputHistory();
  assert.equal(h.prev('x'), 'x');
});

test('InputHistory：add 置顶且相邻去重', () => {
  const h = new InputHistory();
  h.add('a');
  h.add('b');
  h.add('b'); // 相邻重复不再入
  assert.deepEqual(h.snapshot(), ['b', 'a']);
});

test('InputHistory：add 后复位导航', () => {
  const h = new InputHistory();
  h.load(['x']);
  h.prev('draft'); // 进入导航
  h.add('new');
  // add 后再 next 应处于草稿态（返回原文）
  assert.equal(h.next('cur'), 'cur');
});
