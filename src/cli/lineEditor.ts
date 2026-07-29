/**
 * 行编辑器纯核心（display-only 输入层）—— 无任何 I/O 的可单测 reducer。
 *
 * 为什么自绘：完整闭合输入框（文字落在四边框内）无法用 Node `readline` 实现——它每次
 * 按键重绘会 `clearScreenDown` 擦掉光标下方的底边框。故改用 raw-mode 自绘输入器
 * （见 `rawInput.ts`），而本文件是它的纯逻辑内核：缓冲区编辑 + 历史导航全为纯函数，
 * 与终端渲染 / 按键解码解耦，便于单测覆盖。
 *
 * 约束：纯呈现层——不触 store、不改确认强度、不参与写通路控制流。
 */

import { charWidth, visibleWidth } from './style.js';

/** 单行编辑状态：缓冲区文本 + 光标在文本中的下标（0..buffer.length）。 */
export interface LineState {
  readonly buffer: string;
  readonly cursor: number;
}

export const emptyLine = (): LineState => ({ buffer: '', cursor: 0 });

/** 在光标处插入一段文本（通常为单字符），光标右移到插入内容之后。 */
export function insert(s: LineState, text: string): LineState {
  if (text === '') return s;
  const buffer = s.buffer.slice(0, s.cursor) + text + s.buffer.slice(s.cursor);
  return { buffer, cursor: s.cursor + text.length };
}

/** 退格：删除光标左侧一个字符；光标在行首则原样返回。 */
export function backspace(s: LineState): LineState {
  if (s.cursor === 0) return s;
  const buffer = s.buffer.slice(0, s.cursor - 1) + s.buffer.slice(s.cursor);
  return { buffer, cursor: s.cursor - 1 };
}

/** 前向删除（Delete 键）：删除光标右侧一个字符；光标在行尾则原样返回。 */
export function del(s: LineState): LineState {
  if (s.cursor >= s.buffer.length) return s;
  const buffer = s.buffer.slice(0, s.cursor) + s.buffer.slice(s.cursor + 1);
  return { buffer, cursor: s.cursor };
}

export const left = (s: LineState): LineState =>
  s.cursor === 0 ? s : { ...s, cursor: s.cursor - 1 };

export const right = (s: LineState): LineState =>
  s.cursor >= s.buffer.length ? s : { ...s, cursor: s.cursor + 1 };

export const home = (s: LineState): LineState =>
  s.cursor === 0 ? s : { ...s, cursor: 0 };

export const end = (s: LineState): LineState =>
  s.cursor === s.buffer.length ? s : { ...s, cursor: s.buffer.length };

/** 从光标删到行首（Ctrl+U 常见语义）。 */
export const killToStart = (s: LineState): LineState =>
  s.cursor === 0 ? s : { buffer: s.buffer.slice(s.cursor), cursor: 0 };

/** 设为给定文本，光标落到末尾（历史召回时用）。 */
export const setLine = (text: string): LineState => ({
  buffer: text,
  cursor: text.length,
});

// ── 折行布局（纵向）─────────────────────────────────────────────────────────
// 取代了原先的横向滚动窗口。横向滚动把长指令的开头滚出左边界，用户看不见自己
// 打过的字；而 buffer 里的 `\n`（粘贴多行文本时必然出现）在单行渲染下会把闭合
// 框的右边框顶到下一行去。两件事的解法是同一个：把 buffer 铺成若干可视行。

/**
 * 一个可视行（buffer 的一段）。
 *
 * `hardBreak` 区分「这行是被 `\n` 结束的」和「这行是按列折断的」。光标定位要靠它：
 * 软折断的行尾和下一行行首是**同一个 buffer 下标**，光标该落在下一行行首（否则
 * 打满一行后光标会停在右边框上，看着像卡住了）；硬折断的行尾则是它自己的位置。
 */
export interface VisualRow {
  /** 本行文本在 buffer 中的起始下标（含）。 */
  readonly start: number;
  /** 本行文本在 buffer 中的结束下标（不含）。不含结尾的 `\n`。 */
  readonly end: number;
  /** 本行是否由一个 `\n` 结束（该 `\n` 位于 end 处，不计入本行文本）。 */
  readonly hardBreak: boolean;
}

/**
 * 把 buffer 按可视宽 `width` 铺成若干可视行：`\n` 硬折断，超宽按列硬折断。
 *
 * 按列断而非按词断：输入框是动态编辑的，按词断会让光标在打到词中间时来回跳。
 * 宽字符（CJK 占 2 列）不会被劈开 —— 放不下就整个挪到下一行。
 * 恒返回至少一行（空 buffer → 一个空行），渲染方不必特判。
 */
export function layout(buffer: string, width: number): VisualRow[] {
  const w = Math.max(1, width);
  const rows: VisualRow[] = [];
  let start = 0;
  let col = 0;

  for (let i = 0; i < buffer.length; ) {
    const ch = buffer[i];
    if (ch === '\n') {
      rows.push({ start, end: i, hardBreak: true });
      i += 1;
      start = i;
      col = 0;
      continue;
    }
    // 码点可能是代理对（emoji 等）：按码点推进，避免把一个字符劈成两半。
    const cp = String.fromCodePoint(buffer.codePointAt(i) ?? 0);
    const cw = charWidth(cp);
    if (col + cw > w && i > start) {
      // 放不下且本行非空 → 软折断，本字符留给下一行。
      rows.push({ start, end: i, hardBreak: false });
      start = i;
      col = 0;
      continue;
    }
    col += cw;
    i += cp.length;
  }

  rows.push({ start, end: buffer.length, hardBreak: false });
  return rows;
}

/**
 * 光标的二维位置：它在第几个可视行、该行内偏移几列。
 *
 * 列是**可见列**（宽字符计 2），不是字符数 —— 否则含中文时光标会错位。
 */
export function cursorAt(
  buffer: string,
  cursor: number,
  rows: readonly VisualRow[],
): { row: number; col: number } {
  const pos = Math.max(0, Math.min(cursor, buffer.length));
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    const last = r === rows.length - 1;
    // 软折断行的 end 归下一行行首（见 VisualRow.hardBreak）。
    const ownsEnd = last || row.hardBreak;
    if (pos < row.end || (pos === row.end && ownsEnd)) {
      return { row: r, col: visibleWidth(buffer.slice(row.start, pos)) };
    }
  }
  const last = rows[rows.length - 1];
  return { row: rows.length - 1, col: visibleWidth(buffer.slice(last.start, last.end)) };
}

/**
 * Buffer index at or before the given visual column within a row range.
 * Used to re-map "same column, adjacent row" back to a cursor position when
 * the user presses ↑/↓ inside a multi-row buffer.
 */
function colToIndex(buffer: string, rowStart: number, rowEnd: number, targetCol: number): number {
  let col = 0;
  let i = rowStart;
  while (i < rowEnd) {
    const cp = String.fromCodePoint(buffer.codePointAt(i) ?? 0);
    const w = charWidth(cp);
    if (col + w > targetCol) break; // next char overshoots; stay here
    col += w;
    i += cp.length;
  }
  return i;
}

/**
 * Move cursor up one visual row, keeping the same column.
 * Returns null when already on the first row — caller decides (history nav).
 */
export function moveUp(state: LineState, textWidth: number): LineState | null {
  const rows = layout(state.buffer, textWidth);
  const { row, col } = cursorAt(state.buffer, state.cursor, rows);
  if (row === 0) return null;
  const prev = rows[row - 1];
  return { ...state, cursor: colToIndex(state.buffer, prev.start, prev.end, col) };
}

/**
 * Move cursor down one visual row, keeping the same column.
 * Returns null when already on the last row — caller decides (history nav).
 */
export function moveDown(state: LineState, textWidth: number): LineState | null {
  const rows = layout(state.buffer, textWidth);
  const { row, col } = cursorAt(state.buffer, state.cursor, rows);
  if (row === rows.length - 1) return null;
  const next = rows[row + 1];
  return { ...state, cursor: colToIndex(state.buffer, next.start, next.end, col) };
}

/**
 * 跨重启输入历史 + 上下键导航。约定与 readline 一致：内部数组「index 0 = 最新」。
 * 导航语义：未导航时 navIndex = -1（显示用户当前草稿）；↑ 进入历史更旧方向，↓ 回到草稿。
 * 纯状态机——不做任何 I/O（落盘 / 读文件在 CLI 层）。
 */
export class InputHistory {
  private entries: string[] = []; // index 0 = 最新
  private navIndex = -1; // -1 = 未导航（草稿态）
  private draft = ''; // 进入导航前暂存的当前输入

  /** 装入历史（传入顺序须为「最新在前」，与 readline.history 约定一致）。 */
  load(lines: string[]): void {
    this.entries = [...lines];
  }

  /** 供持久化读取的快照（最新在前）。 */
  snapshot(): string[] {
    return [...this.entries];
  }

  /** 提交一行：置顶为最新（去重相邻重复），并复位导航。 */
  add(line: string): void {
    if (line !== '' && this.entries[0] !== line) {
      this.entries.unshift(line);
    }
    this.reset();
  }

  /** 复位导航到草稿态（每次开始新的一行输入前调用）。 */
  reset(): void {
    this.navIndex = -1;
    this.draft = '';
  }

  /** ↑：向更旧移动。首次按下暂存当前草稿。到最旧则停住。返回应显示的文本。 */
  prev(current: string): string {
    if (this.entries.length === 0) return current;
    if (this.navIndex === -1) {
      this.draft = current; // 暂存草稿
      this.navIndex = 0;
    } else if (this.navIndex < this.entries.length - 1) {
      this.navIndex += 1;
    }
    return this.entries[this.navIndex];
  }

  /** ↓：向更新移动。回到草稿态则显示暂存的草稿。返回应显示的文本。 */
  next(current: string): string {
    if (this.navIndex === -1) return current; // 已在草稿态
    if (this.navIndex === 0) {
      this.navIndex = -1;
      return this.draft;
    }
    this.navIndex -= 1;
    return this.entries[this.navIndex];
  }
}
