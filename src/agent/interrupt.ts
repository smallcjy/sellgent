/**
 * 中断侧纯函数 —— 双击判定与 abort 消歧（v0.0.5，实现计划 §4.2 / §4.5）。
 *
 * 只收**纯函数**（不碰 IO、不依赖真实 SIGINT 时序），便于单测（NF-5.1）。
 * CLI 的 SIGINT 接线在 cli.ts，调用这里的 resolveCtrlCAction 决定动作。
 */

/** 一次 Ctrl+C 的动作（CLI 据此决定取消当前指令 / 退出 / 提示再按）。 */
export type CtrlCAction = 'cancel-run' | 'exit' | 'warn-exit';

/** Ctrl+C 双击判定所需的最小状态。 */
export interface CtrlCState {
  /** 当前是否有指令在跑（普通指令或 undo）。 */
  running: boolean;
  /** 上一次 Ctrl+C 的时间戳（毫秒）；从未按过为 null。 */
  lastCtrlCAt: number | null;
}

/**
 * 决定一次 Ctrl+C 的动作（仿 openclaw tui.ts:462-485 的纯函数双击判定）：
 * - 运行中第一次：取消当前指令（透传 abort 到 chat / 分派）。
 * - 空闲且在窗口内再次按：安全退出（等价 exit）。
 * - 空闲首次（或窗口外）：提示"再按一次退出"。
 *
 * 守需求 §2.2：运行中取消 / 输入态双击退出；逻辑正确性不依赖真实信号时序（NF-5.1）。
 */
export function resolveCtrlCAction(
  state: CtrlCState,
  now: number,
  exitWindowMs: number,
): CtrlCAction {
  if (state.running) return 'cancel-run';
  if (state.lastCtrlCAt != null && now - state.lastCtrlCAt <= exitWindowMs) {
    return 'exit';
  }
  return 'warn-exit';
}

/**
 * 消歧"用户取消"vs 其它错误（仿 claude-code claude.ts:2434-2461）。
 * openai SDK 取消会抛 APIUserAbortError；原生 AbortController 抛 DOMException('AbortError')。
 * 判 name 即可，不耦合具体 SDK 类型。
 */
export function isAbortError(err: unknown): boolean {
  const name = (err as { name?: string } | null)?.name;
  return name === 'AbortError' || name === 'APIUserAbortError';
}
