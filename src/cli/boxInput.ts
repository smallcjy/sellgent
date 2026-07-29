/**
 * 闭合输入框的纯渲染核心（display-only）—— 给定编辑状态 + 终端宽度，
 * 算出要打印的每一行文本与光标应落的行/列。不发任何转义序列、不碰 stdin/stdout，
 * 便于单测逐项覆盖。转义序列的发射在 rawInput.ts。
 *
 * 约束：纯呈现层——不触 store、不改确认强度、不参与写通路控制流。
 */

import { layout, cursorAt, type LineState } from './lineEditor.js';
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
 * 框内内容区最多显示多少可视行，超出则在框内纵向滚动。
 *
 * 不设上限的话粘贴 40 行会占满屏幕，而且重绘靠「光标上移回块顶」定位（见
 * rawInput 的 composeRedraw）—— 块比终端还高时终端会滚动，上移的行数就不再对应块顶。
 */
const MAX_CONTENT_ROWS = 10;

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
 * 内容行超过 MAX_CONTENT_ROWS 时的纵向窗口：取一段含光标的连续行。
 *
 * 光标尽量居窗口中部（与旧的横向滚动同一手法），两端夹紧到合法范围。纯函数 ——
 * 渲染无状态，同一个 (rows, cursorRow) 永远算出同一个窗口。
 */
export function verticalWindow(
  rowCount: number,
  cursorRow: number,
  maxRows: number,
): { start: number; end: number } {
  if (rowCount <= maxRows) return { start: 0, end: rowCount };
  let start = cursorRow - Math.floor(maxRows / 2);
  start = Math.max(0, Math.min(start, rowCount - maxRows));
  return { start, end: start + maxRows };
}

/**
 * 渲染闭合输入框。高度随内容变化：顶边 + 1..MAX_CONTENT_ROWS 个内容行 + 底边。
 *
 * 文本超出框宽时按列折到下一行（不再横向滚动 —— 那会把指令开头滚出左边界）；buffer
 * 里的 `\n` 是硬折断。内容行数超过上限时在框内纵向滚动，并在被截断的那条边框上留
 * 一个 `⋯` 标记 —— 静默藏字正是这次要修的毛病，纵向不能再犯一遍。
 *
 * 续行左侧对齐到首行正文（提示符宽度的空白），让一条长指令读起来是一段而不是一堆。
 */
export function renderInputBox(state: LineState, cols: number): BoxRender {
  const { innerWidth } = boxDims(cols);
  const textWidth = Math.max(1, innerWidth - PROMPT_WIDTH);

  const rows = layout(state.buffer, textWidth);
  const cur = cursorAt(state.buffer, state.cursor, rows);
  const win = verticalWindow(rows.length, cur.row, MAX_CONTENT_ROWS);

  const v = gray(ROUND_BOX.v);
  const lines: string[] = [
    edge(ROUND_BOX.tl, ROUND_BOX.tr, innerWidth, win.start > 0),
  ];

  for (let r = win.start; r < win.end; r++) {
    const row = rows[r];
    const text = state.buffer.slice(row.start, row.end);
    // 提示符只在第一行；续行用等宽空白顶格，正文左边界因此始终对齐。
    const lead = r === 0 ? bold(green(PROMPT)) : ' '.repeat(PROMPT_WIDTH);
    const pad = Math.max(0, innerWidth - PROMPT_WIDTH - visibleWidth(text));
    lines.push(`${v} ${lead}${text}${' '.repeat(pad)} ${v}`);
  }

  lines.push(edge(ROUND_BOX.bl, ROUND_BOX.br, innerWidth, win.end < rows.length));

  // 列定位：`│`(col0) + ` `(col1) + 提示符/等宽空白(col2..) + 正文。
  return {
    lines,
    cursorLine: 1 + (cur.row - win.start),
    cursorCol: 2 + PROMPT_WIDTH + cur.col,
  };
}

/** 一条水平边框；`truncated` 时在中间嵌一个 `⋯`，示意该方向还有看不见的行。 */
function edge(left: string, right: string, innerWidth: number, truncated: boolean): string {
  const span = innerWidth + 2;
  if (!truncated) return gray(`${left}${ROUND_BOX.h.repeat(span)}${right}`);
  const before = Math.floor((span - 1) / 2);
  const after = span - 1 - before;
  return gray(
    `${left}${ROUND_BOX.h.repeat(before)}${glyph.more}${ROUND_BOX.h.repeat(after)}${right}`,
  );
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
