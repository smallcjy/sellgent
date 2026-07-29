/**
 * Raw-mode 自绘输入器（display-only I/O 层）—— 把按键解码 + 编辑状态（lineEditor）
 * + 闭合框渲染（boxInput）粘合起来，并把光标定位转义序列发到 stdout。
 *
 * 为什么自绘而非 readline：完整闭合输入框（文字落在四边框内）无法用 readline 实现——它每次
 * 按键 `clearScreenDown` 会擦掉光标下方的底边框。故本层进入 raw 模式亲自解码按键、整块重绘。
 *
 * 安全相关的行为：
 * - raw 模式下 Ctrl+C 不再触发 SIGINT，而是作为按键 `\x03` 到达——本层把它转交给注入的
 *   `onCtrlC` 回调，CLI 仍用既有 `resolveCtrlCAction` 裁决（运行中取消 / 空闲双击退出），
 *   语义与 readline 版逐字节等价。
 * - 确认等待中被 abort（Ctrl+C→controller.abort）→ 内联读取以 `aborted` 收尾 →
 *   `ask()` 返回空串 → 写不执行（默认安全方向）。
 * - 非 TTY（管道 / CI / 测试）无法进 raw 模式：降级为 readline 行读取，行为与旧版一致。
 *
 * 纯逻辑（缓冲编辑 / 历史 / 框渲染）已在 lineEditor.ts / boxInput.ts 单测覆盖；本层只做 I/O 粘合。
 */

import { stdin, stdout } from 'node:process';
import { emitKeypressEvents, createInterface, type Interface } from 'node:readline';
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
  moveUp,
  moveDown,
  type LineState,
  type InputHistory,
} from './lineEditor.js';
import { renderInputBox, renderInline, boxDims } from './boxInput.js';

/** 一次行读取的结果。 */
export type ReadResult =
  | { kind: 'line'; value: string } // 用户按 Enter 提交（可能空串）
  | { kind: 'eof' } // Ctrl+D / 流结束
  | { kind: 'aborted' } // 被注入的 AbortSignal 取消（确认等待中 Ctrl+C）
  | { kind: 'interrupt' }; // readBox 中按下 Ctrl+C（由 CLI 走 resolveCtrlCAction 裁决 warn/exit）

/** Node keypress 事件的 key 结构（部分字段）。 */
interface KeyInfo {
  sequence?: string;
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
}

/**
 * Raw-mode 输入器。整个会话期间持有 stdin 的 raw 模式与一个常驻 keypress 监听：
 * Ctrl+C 恒转交 onCtrlC（即使没有在读行——对应「运行中按 Ctrl+C 取消」）；其余按键仅在
 * 有活动读取（readBox / readInline）时消费。
 */
export class RawInput {
  private readonly tty: boolean = Boolean(stdin.isTTY && stdout.isTTY);
  private started = false;
  /** 当前活动读取的按键分发器（无活动读取时为 null）。 */
  private active: ((str: string, key: KeyInfo) => void) | null = null;
  /** Ctrl+C 回调：CLI 注入 resolveCtrlCAction 裁决逻辑（常驻，不随读取起止变化）。 */
  onCtrlC: () => void = () => {};

  /** 进入 raw 模式并挂常驻 keypress 监听（幂等）。非 TTY 下 no-op（走 readline 降级）。 */
  start(): void {
    if (this.started || !this.tty) {
      this.started = true;
      return;
    }
    emitKeypressEvents(stdin);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('keypress', this.onKeypress);
    this.started = true;
  }

  /** 退出 raw 模式并摘除监听（幂等）。 */
  stop(): void {
    if (!this.tty) return;
    stdin.off('keypress', this.onKeypress);
    try {
      stdin.setRawMode(false);
    } catch {
      /* 已关闭 / 非 TTY：忽略 */
    }
    stdin.pause();
  }

  /**
   * 常驻按键分发。Ctrl+C 的路由：
   * - 有活动读取（在输入框 / 内联确认里阻塞）→ 交给该读取自行收尾：readBox → `interrupt`
   *   （CLI 走 resolveCtrlCAction 裁决 warn/exit），readInline → `aborted`（确认取消＝非确认）。
   * - 无活动读取（正在跑 kernel.run）→ 交常驻 onCtrlC → resolveCtrlCAction 判 cancel-run。
   * 其余按键仅在有活动读取时消费。
   */
  private onKeypress = (str: string, key: KeyInfo): void => {
    if (key && key.ctrl && key.name === 'c') {
      if (this.active) this.active(str, key);
      else this.onCtrlC();
      return;
    }
    this.active?.(str, key);
  };

  /**
   * 主指令输入：闭合框 + 上下键历史召回。返回提交的整行（含空串 → 调用方 continue）。
   * @param history 输入历史状态机（↑/↓ 导航，提交后由调用方 add）。
   */
  readBox(history: InputHistory): Promise<ReadResult> {
    if (!this.tty) return this.readFallback(`› `);
    return new Promise<ReadResult>((resolve) => {
      let state = emptyLine();
      let lineCount = 0; // 上次绘制占用的物理行数（用于重绘时清除旧块）
      let cursorLine = 0; // 上次绘制后光标停在块内第几行（0 基）

      const draw = (): void => {
        const r = renderInputBox(state, stdout.columns ?? 80);
        stdout.write(composeRedraw(r.lines, r.cursorLine, r.cursorCol, cursorLine, lineCount));
        lineCount = r.lines.length;
        cursorLine = r.cursorLine;
      };

      const finish = (result: ReadResult): void => {
        this.active = null;
        // 光标移到框底之下另起一行，保留已绘制的框（连同已提交文字）。
        stdout.write(moveBelow(lineCount, cursorLine) + '\n');
        resolve(result);
      };

      history.reset();
      draw();

      this.active = (str: string, key: KeyInfo): void => {
        const k = key?.name;
        if (key?.ctrl && key.name === 'c') {
          // 输入框内 Ctrl+C：交 CLI 走 resolveCtrlCAction 裁决（warn-exit / exit）。
          // 收尾时保留当前已输入内容的框，光标移到框底之下另起一行。
          return finish({ kind: 'interrupt' });
        }
        if (k === 'return' || k === 'enter') {
          // Backslash at line-end: universal fallback for inserting a hard newline.
          if (state.buffer.endsWith('\\')) {
            state = insert(backspace(state), '\n');
            draw();
            return;
          }
          // Empty Enter: ignore — don't commit the box, don't draw a new one.
          // Before this guard, each empty Enter would leave a blank box on screen
          // and immediately draw another one below it.
          if (state.buffer === '') return;
          finish({ kind: 'line', value: state.buffer });
          return;
        }
        if (key?.ctrl && key.name === 'd') {
          if (state.buffer === '') return finish({ kind: 'eof' });
          state = del(state);
        } else if (key?.ctrl && key.name === 'u') {
          state = killToStart(state);
        } else if (key?.ctrl && key.name === 'a') {
          state = home(state);
        } else if (key?.ctrl && key.name === 'e') {
          state = end(state);
        } else if (key?.ctrl && key.name === 'j') {
          // Ctrl+J — primary newline key: keeps Enter reserved for submit.
          state = insert(state, '\n');
        } else if (key?.meta && (k === 'return' || k === 'enter')) {
          // Alt+Enter — works in most terminals (sends \x1b\r in raw mode).
          state = insert(state, '\n');
        } else if (k === 'backspace') {
          state = backspace(state);
        } else if (k === 'delete') {
          state = del(state);
        } else if (k === 'left') {
          state = left(state);
        } else if (k === 'right') {
          state = right(state);
        } else if (k === 'home') {
          state = home(state);
        } else if (k === 'end') {
          state = end(state);
        } else if (k === 'up') {
          // In a multi-row buffer navigate between rows first; fall through to
          // history only when already on the first row.
          const tw = Math.max(1, boxDims(stdout.columns ?? 80).innerWidth - 2);
          const moved = moveUp(state, tw);
          state = moved !== null ? moved : setLine(history.prev(state.buffer));
        } else if (k === 'down') {
          const tw = Math.max(1, boxDims(stdout.columns ?? 80).innerWidth - 2);
          const moved = moveDown(state, tw);
          state = moved !== null ? moved : setLine(history.next(state.buffer));
        } else if (isPrintable(str, key)) {
          state = insert(state, str);
        } else {
          return; // 未知控制键：忽略，不重绘
        }
        draw();
      };
    });
  }

  /**
   * 短内联输入（y/N 确认 / 会话选择等）。可接 AbortSignal：等待中 signal 触发 → resolve
   * `aborted`（确认等待中 Ctrl+C 的落点，保证「取消＝非确认」的安全方向）。
   * @param label 提示文案（已着色）；实时显示在其后。
   */
  readInline(label: string, opts: { signal?: AbortSignal } = {}): Promise<ReadResult> {
    if (!this.tty) return this.readFallback(label, opts);
    return new Promise<ReadResult>((resolve) => {
      let state = emptyLine();
      const signal = opts.signal;

      const draw = (): void => {
        const { line, cursorCol } = renderInline(state, label);
        // 单行内联：回车首列 → 清行 → 打印 → 定位光标列。
        stdout.write(`\r\x1b[K${line}\r${cursorCol > 0 ? `\x1b[${cursorCol}C` : ''}`);
      };

      const cleanup = (): void => {
        this.active = null;
        signal?.removeEventListener('abort', onAbort);
      };
      const finish = (result: ReadResult): void => {
        cleanup();
        stdout.write('\n');
        resolve(result);
      };
      const onAbort = (): void => finish({ kind: 'aborted' });

      if (signal?.aborted) {
        // 已经是 abort 态：直接安全收尾（不进入编辑）。
        stdout.write('\n');
        resolve({ kind: 'aborted' });
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });

      draw();

      this.active = (str: string, key: KeyInfo): void => {
        const k = key?.name;
        if (key?.ctrl && key.name === 'c') {
          // 内联确认 / 选择中 Ctrl+C：以 aborted 收尾（确认取消＝非确认，默认安全方向）。
          return finish({ kind: 'aborted' });
        }
        if (k === 'return' || k === 'enter') {
          return finish({ kind: 'line', value: state.buffer });
        }
        if (key?.ctrl && key.name === 'd') {
          return finish({ kind: 'eof' });
        }
        if (k === 'backspace') state = backspace(state);
        else if (k === 'delete') state = del(state);
        else if (k === 'left') state = left(state);
        else if (k === 'right') state = right(state);
        else if (k === 'home' || (key?.ctrl && key.name === 'a')) state = home(state);
        else if (k === 'end' || (key?.ctrl && key.name === 'e')) state = end(state);
        else if (isPrintable(str, key)) state = insert(state, str);
        else return;
        draw();
      };
    });
  }

  /**
   * 非 TTY 降级读取（管道 / CI / 重定向）：用一次性 readline 读一行。无框、无实时编辑，
   * 但提交语义（含空串）与 raw 路径一致，保证脚本化调用不被破坏。
   */
  private readFallback(
    label: string,
    opts: { signal?: AbortSignal } = {},
  ): Promise<ReadResult> {
    return new Promise<ReadResult>((resolve) => {
      const rl: Interface = createInterface({ input: stdin, output: stdout });
      const signal = opts.signal;
      const onAbort = (): void => {
        rl.close();
        resolve({ kind: 'aborted' });
      };
      if (signal?.aborted) {
        rl.close();
        return resolve({ kind: 'aborted' });
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      rl.question(label, (answer) => {
        signal?.removeEventListener('abort', onAbort);
        rl.close();
        resolve({ kind: 'line', value: answer });
      });
      rl.on('close', () => {
        // Ctrl+D / EOF 且未通过 question 回调：视为 eof（若已 resolve 则无副作用）。
        signal?.removeEventListener('abort', onAbort);
        resolve({ kind: 'eof' });
      });
    });
  }
}

/** 是否为可插入的可见字符（排除控制键 / 带 ctrl·meta 修饰的组合）。 */
function isPrintable(str: string, key: KeyInfo): boolean {
  if (!str) return false;
  if (key?.ctrl || key?.meta) return false;
  // 过滤控制字符（\x00-\x1f, \x7f）；允许普通可见字符与多字节（粘贴 / CJK）。
  // eslint-disable-next-line no-control-regex
  return !/[\x00-\x1f\x7f]/.test(str) || str.length > 1;
}

/**
 * 组装一次「整块重绘」的输出串（display-only）：先把光标从上次停留的行移回块顶并清屏
 * 向下，再打印新行，最后把光标定位到目标行/列。首次绘制（prevLineCount=0）不做上移。
 *
 * `prevCursorLine` 必须由调用方记账，不能假设。框的高度随内容变化（折行 / `\n`），
 * 光标也不再恒在第 1 行；写死 `\x1b[1A` 会在框长高后把上一块的残影留在屏幕上。
 *
 * @param lines 待打印的可视行。
 * @param cursorLine 目标光标所在行下标（0 基）。
 * @param cursorCol 目标光标列（0 基可见列）。
 * @param prevCursorLine 上次绘制后光标停在块内的行下标（0 基）。
 * @param prevLineCount 上次绘制的行数；>0 表示重绘（需先回到块顶）。
 */
function composeRedraw(
  lines: string[],
  cursorLine: number,
  cursorCol: number,
  prevCursorLine: number,
  prevLineCount: number,
): string {
  let out = '';
  if (prevLineCount > 0 && prevCursorLine > 0) {
    // 回到块顶（第 0 行）首列。上移的是「相对行数」，终端即使滚动过也仍然成立。
    out += `\x1b[${prevCursorLine}A`;
  }
  out += `\r`;
  out += `\x1b[0J`; // 清除光标及其下方，去掉旧块残影（框变矮时靠这一句擦净）
  out += lines.join('\n');
  // 打印后光标在末行行尾；上移到目标行、回首列、右移到目标列。
  const up = lines.length - 1 - cursorLine;
  if (up > 0) out += `\x1b[${up}A`;
  out += `\r`;
  if (cursorCol > 0) out += `\x1b[${cursorCol}C`;
  return out;
}

/** 提交时把光标从 `fromLine` 移到块底之下（供另起新行）。 */
function moveBelow(lineCount: number, fromLine: number): string {
  const down = lineCount - 1 - fromLine;
  return down > 0 ? `\x1b[${down}B\r` : `\r`;
}
