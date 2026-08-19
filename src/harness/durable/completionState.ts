/**
 * 模型提出的任务终止候选；候选本身不是完成事实。
 *
 * @property id - 由 Run、round 和可选 tool call 决定的稳定 ID。
 * @property round - 提出候选的 1-based 模型轮次。
 * @property source - 显式 finish tool 或无 tool call 的模型响应。
 * @property toolCallId - 显式 finish tool 的调用 ID；隐式候选不存在。
 * @property outcome - 模型请求的终止方向。
 * @property summary - 已存在于模型 checkpoint 中的用户可读总结副本。
 * @property status - checking 表示尚未由系统决议；其余值是持久化结论。
 * @property requestedAt - 候选与模型或工具边界一起提交的时间。
 * @property resolvedAt - 系统提交决议的时间。
 * @property reason - 拒绝候选时提供给下一轮的非敏感原因。
 *
 * @remarks
 * `checking` 是 Run phase 的正交子游标。它存在时不得启动新的模型、工具或浏览器写入；
 * 进程恢复只能继续完成检查。后续外部 witness 也归属该对象，不能反向把模型声明当成事实。
 */
export type DurableCompletionState = {
  id: string;
  round: number;
  source: 'finish_tool' | 'model_response';
  toolCallId?: string;
  outcome: 'done' | 'blocked';
  summary: string;
  status: 'checking' | 'verified' | 'rejected';
  requestedAt: string;
  resolvedAt?: string;
  reason?: string;
};

/** Kernel 或 ToolDispatcher 交给 RunStore 的 completion 候选输入。 */
export type PrepareCompletionInput = {
  round: number;
  source: DurableCompletionState['source'];
  toolCallId?: string;
  outcome: DurableCompletionState['outcome'];
  summary: string;
};

/**
 * 为同一逻辑 completion 候选生成跨进程稳定 ID。
 *
 * @param runId - 持久 Run ID。
 * @param round - 提出候选的模型轮次。
 * @param toolCallId - 显式 finish tool 的调用 ID；隐式候选省略。
 * @returns 不包含模型总结或页面内容的稳定 candidate ID。
 */
export function durableCompletionId(
  runId: string,
  round: number,
  toolCallId?: string,
): string {
  return `${runId}:${round}:completion:${toolCallId ?? 'model'}`;
}
