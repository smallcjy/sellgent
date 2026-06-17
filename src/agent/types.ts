/**
 * 内核类型 —— agent 循环、工具调用、停止条件相关。
 */

/** LLM 请求执行的一次工具调用。 */
export interface ToolCall {
  /** OpenAI 工具调用 ID，回写结果时需对应。 */
  id: string;
  /** 工具名 */
  name: string;
  /** 原始参数字符串（LLM 输出的 JSON 文本，可能非法）。 */
  rawArguments: string;
}

/** 工具执行结果，回写进对话历史。 */
export interface ToolResult {
  toolCallId: string;
  /** 给 LLM 看的结果文本（成功数据 / 取消信息 / 错误信息）。 */
  content: string;
}

/** agent 循环的终止原因。 */
export type StopReason =
  | 'completed' // LLM 不再调用工具，正常终止
  | 'max_rounds' // 达到最大轮数兜底（NF-2.2）
  | 'error'; // 本轮异常安全终止（NF-2.1）

export interface LoopResult {
  stopReason: StopReason;
  /** 终止时给用户的提示文本（若有）。 */
  message?: string;
}
