import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boxDims, renderInputBox, renderInline } from './boxInput.js';
import { setLine, emptyLine } from './lineEditor.js';
import { visibleWidth, stripAnsi } from './style.js';

test('boxDims：留最后一列，夹在合理区间', () => {
  const d = boxDims(80);
  assert.equal(d.totalWidth, 79); // 80 - 1
  assert.equal(d.innerWidth, 75); // 79 - 4
});

test('boxDims：极窄终端有下限', () => {
  const d = boxDims(10);
  assert.ok(d.totalWidth >= 24);
  assert.ok(d.innerWidth >= 20);
});

test('boxDims：极宽终端有上限', () => {
  const d = boxDims(400);
  assert.equal(d.totalWidth, 120);
});

test('renderInputBox：恒 3 行，光标在内容行(1)', () => {
  const r = renderInputBox(setLine('hello'), 80);
  assert.equal(r.lines.length, 3);
  assert.equal(r.cursorLine, 1);
});

test('renderInputBox：顶/底边可见宽相等（对齐）', () => {
  const r = renderInputBox(setLine('hi'), 80);
  assert.equal(visibleWidth(r.lines[0]), visibleWidth(r.lines[2]));
});

test('renderInputBox：内容行可见宽 = 顶边宽（右侧补空对齐）', () => {
  const r = renderInputBox(setLine('hi'), 80);
  assert.equal(visibleWidth(r.lines[1]), visibleWidth(r.lines[0]));
});

test('renderInputBox：空输入也渲染完整框', () => {
  const r = renderInputBox(emptyLine(), 80);
  assert.equal(r.lines.length, 3);
  // 光标应落在提示符之后：`│`(0) ` `(1) `›`(2) ` `(3) → col 4
  assert.equal(r.cursorCol, 4);
});

test('renderInputBox：光标列按可见宽计（CJK 全角占 2 列）', () => {
  const r = renderInputBox(setLine('中文'), 80);
  // 前缀 4 列 + 2 个全角字符 = 4 + 4 = 8
  assert.equal(r.cursorCol, 8);
});

test('renderInputBox：内容不含裸换行（单行框）', () => {
  const r = renderInputBox(setLine('a'.repeat(200)), 80);
  for (const ln of r.lines) {
    assert.ok(!ln.includes('\n'));
  }
});

test('renderInline：光标列 = 标签可见宽 + 光标位置', () => {
  const { line, cursorCol } = renderInline(setLine('yes'), 'Confirm? ');
  assert.ok(line.includes('yes'));
  assert.equal(cursorCol, visibleWidth('Confirm? ') + 3);
});

test('stripAnsi：去除着色序列', () => {
  assert.equal(stripAnsi('\x1b[31mred\x1b[0m'), 'red');
});

test('visibleWidth：CJK 计 2，ASCII 计 1', () => {
  assert.equal(visibleWidth('ab'), 2);
  assert.equal(visibleWidth('中文'), 4);
  assert.equal(visibleWidth('a中'), 3);
});
