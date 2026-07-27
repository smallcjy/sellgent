/**
 * 内核类型 —— agent 循环、工具调用、停止条件相关。
 */

import type { Tool } from '../tools/registry.js';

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

// ── 管控契约层类型 ──────────────────────
// 风险三档 + 策略四态裁决 + 一次裁决的完整结果。核心定义在 core，循环只认这些类型。

/** 风险等级三档（不设第四档 critical——硬门承担「永远人工」红线）。 */
export type RiskLevel = 'low' | 'medium' | 'high';

/** 策略裁决四态（封闭枚举，core 定义；循环直接 switch，不走布尔降维）。 */
export type Decision = 'auto_approve' | 'confirm' | 'double_confirm' | 'deny';

/** 策略裁决上下文（纯数据入参，无副作用）。 */
export interface PolicyContext {
  toolName: string;
  args: unknown;
  /** 已经定级器上调后的有效风险。 */
  effectiveRisk: RiskLevel;
  /** 是否命中硬门（供策略参考，但硬门最终由内核后置兜底）。 */
  isSensitive: boolean;
}

/** 一次 gateDecision 的完整裁决结果（供确认强度选择 + 审计留痕）。 */
export interface GateResult {
  effectiveRisk: RiskLevel;
  sensitive: boolean;
  /** 已含硬门后置改写的最终裁决。 */
  decision: Decision;
}

/** agent 循环的终止原因。 */
export type StopReason =
  | 'completed' // LLM 不再调用工具，正常终止
  | 'max_rounds' // 达到最大轮数兜底
  | 'error' // 本轮异常安全终止
  | 'aborted'; // 用户中断，停在一致状态

export interface LoopResult {
  stopReason: StopReason;
  /** Terminal browser outcome, when this turn owned a browser task. */
  browserOutcome?: import('../browser/browserTask.js').BrowserTaskOutcome;
  /** 终止时给用户的提示文本（若有）。 */
  message?: string;
}

/**
 * 回滚一批逆向写的结果汇总。
 * 逐条独立确认 / 独立落地 / 允许部分成功——各计数互不影响。
 */
export interface RollbackResult {
  /** 成功还原（记 rolledback）的条数。 */
  rolledback: number;
  /** 用户取消（记 cancelled）的条数。 */
  cancelled: number;
  /** 落地报错（记 failed）的条数。 */
  failed: number;
  /** 逆向写未知态（超时 / 网络断，记 unknown）的条数。 */
  unknown: number;
  /** 跳过的条数（商品不存在 / 不可逆 refused / 无字段变更可还原）。 */
  skipped: number;
}

/**
 * 一个 tool_call 经「准备段」（解析 + 校验）后的结果。
 * - ok=true：可执行，带解析好的 tool 与 args，供分区按 kind 归类；
 * - ok=false：非法 / 未知 / 校验失败，直接落为即时错误结果，不进读 / 写批。
 * 准备段不触达任何工具执行，故失败安全天然成立。
 */
export type PreparedCall =
  | { ok: true; id: string; tool: Tool<any>; args: any }
  | { ok: false; id: string; error: string };
