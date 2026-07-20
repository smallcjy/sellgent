/**
 * 闭合输入框的纯渲染核心（display-only，NF-4.1）—— 给定编辑状态 + 终端宽度，
 * 算出要打印的每一行文本与光标应落的行/列。不发任何转义序列、不碰 stdin/stdout，
 * 便于 `node:test` 逐项覆盖（唯一硬闸门＝代码正确性）。转义序列的发射在 rawInput.ts。
 *
 * 约束：纯呈现层——不触 store、不改确认强度、不参与写通路控制流。
 */

import { windowView, type LineState } from './lineEditor.js';
import {
  bold,
  green,
  gray,
  glyph,
  visibleWidth,
  ROUND_BOX,
} from './style.js';

/** 渲染结果：待打印的多行 + 光标定位（行、列均 0 基，相对本次渲染块的左上角）。 */
export interface BoxRender {
  /** 待打印的可视行（含 ANSI 着色）。 */
  lines: string[];
  /** 光标所在行下标（0 基，指向 lines 中的一行）。 */
  cursorLine: number;
  /** 光标所在列（0 基，可见列偏移，从该行行首算起）。 */
  cursorCol: number;
}

/** 提示符 `› `（含尾随空格）的可见宽度。 */
const PROMPT = `${glyph.prompt} `;
const PROMPT_WIDTH = visibleWidth(PROMPT); // = 2

/**
 * 输入框总宽 / 内宽计算（自适应终端）。总宽留出最后一列不写，规避「写满末列触发延迟折行」
 * 的终端怪异行为；夹在合理区间避免过窄 / 过宽。
 * - 结构（每行）：`│` + ` ` + inner(innerWidth) + ` ` + `│` = innerWidth + 4 = totalWidth。
 */
export function boxDims(cols: number): { totalWidth: number; innerWidth: number } {
  const usable = Math.max(24, (cols || 80) - 1); // 留最后一列
  const totalWidth = Math.min(usable, 120);
  const innerWidth = Math.max(20, totalWidth - 4);
  return { totalWidth, innerWidth };
}

/**
 * 渲染闭合输入框（恒 3 行：顶边 / 内容行 / 底边）。内容行 = `│ › <可视文本窗口> │`，
 * 文本超出可视宽时横向滚动使光标始终可见（windowView）。光标恒在中间那行（cursorLine=1）。
 */
export function renderInputBox(state: LineState, cols: number): BoxRender {
  const { innerWidth } = boxDims(cols);
  const textWidth = Math.max(1, innerWidth - PROMPT_WIDTH);
  const view = windowView(state.buffer, state.cursor, textWidth);

  const v = gray(ROUND_BOX.v);
  const top = gray(`${ROUND_BOX.tl}${ROUND_BOX.h.repeat(innerWidth + 2)}${ROUND_BOX.tr}`);
  const bottom = gray(`${ROUND_BOX.bl}${ROUND_BOX.h.repeat(innerWidth + 2)}${ROUND_BOX.br}`);

  // 内容内文（着色）：提示符 + 可视文本窗口；按可见宽右侧补空到 innerWidth。
  const innerColored = bold(green(PROMPT)) + view.text;
  const pad = Math.max(0, innerWidth - PROMPT_WIDTH - visibleWidth(view.text));
  const content = `${v} ${innerColored}${' '.repeat(pad)} ${v}`;

  // 列定位：`│`(col0) + ` `(col1) + 提示符(col2..) + 文本窗口。光标前文按「可见宽」计
  // （CJK 全角占 2 列），而非字符数——否则含中文时光标会错位。
  const beforeCursor = visibleWidth(view.text.slice(0, view.cursorCol));
  const cursorCol = 2 + PROMPT_WIDTH + beforeCursor;

  return { lines: [top, content, bottom], cursorLine: 1, cursorCol };
}

/**
 * 内联提示渲染（用于 y/N 确认 / 会话选择等短输入，非框）。返回单行 `label + buffer`
 * 与光标列。多行提示（如确认预览）由调用方先静态打印前置行，这里只渲染最后的实时行。
 */
export function renderInline(
  state: LineState,
  label: string,
): { line: string; cursorCol: number } {
  const line = label + state.buffer;
  const cursorCol = visibleWidth(label) + state.cursor;
  return { line, cursorCol };
}
