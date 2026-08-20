import type { DurableAction } from '../session/sessionStore.js';

/** 对 UNKNOWN Action 进行只读页面探查后的确定性结果。 */
export type ActionEffectResult =
  | { status: 'verified'; content: string }
  | { status: 'failed'; content: string }
  | { status: 'recovery_required'; content: string };

/**
 * 外部环境对账端口。
 *
 * @remarks 实现只能观察并比较效果，不得重放 Action 或使用旧浏览器 ref。
 */
export type ActionEffectReconciler = {
  reconcileAction(
    action: DurableAction,
    signal?: AbortSignal,
  ): Promise<ActionEffectResult>;
};

/** 已收敛 Action 在任务完成前再次读取 expected-after 效果的只读端口。 */
export type ActionExpectedEffectVerifier = {
  verifyExpectedAfter(
    action: DurableAction,
    signal?: AbortSignal,
  ): Promise<ActionEffectResult>;
};
