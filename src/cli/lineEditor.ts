/**
 * 行编辑器纯核心（display-only 输入层，NF-4.1）—— 无任何 I/O 的可单测 reducer。
 *
 * 为什么自绘：完整闭合输入框（文字落在四边框内）无法用 Node `readline` 实现——它每次
 * 按键重绘会 `clearScreenDown` 擦掉光标下方的底边框。故改用 raw-mode 自绘输入器
 * （见 `rawInput.ts`），而本文件是它的纯逻辑内核：缓冲区编辑 + 历史导航全为纯函数，
 * 与终端渲染 / 按键解码解耦，便于 `node:test` 覆盖（唯一硬闸门＝代码正确性）。
 *
 * 约束：纯呈现层——不触 store、不改确认强度、不参与写通路控制流。
 */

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

/**
 * 可视窗口计算（横向滚动）：文本超出可视宽 `width` 时，取一个含光标的窗口切片，
 * 使光标始终可见。返回窗口内可视文本与光标在窗口内的列偏移（纯函数，供渲染定位）。
 * 约定 width >= 1。短文本（<= width）不滚动，start=0。
 */
export function windowView(
  buffer: string,
  cursor: number,
  width: number,
): { text: string; cursorCol: number; start: number } {
  const w = Math.max(1, width);
  if (buffer.length <= w) {
    return { text: buffer, cursorCol: cursor, start: 0 };
  }
  // 光标居中式滚动：把光标尽量放窗口中部，两端夹紧到合法范围。
  let start = cursor - Math.floor(w / 2);
  start = Math.max(0, Math.min(start, buffer.length - w));
  return { text: buffer.slice(start, start + w), cursorCol: cursor - start, start };
}

/**
 * 跨重启输入历史 + 上下键导航（NF-4.2）。约定与 readline 一致：内部数组「index 0 = 最新」。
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
