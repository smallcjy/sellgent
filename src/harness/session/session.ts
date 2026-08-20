import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import {
  buildLlmView,
  packLlmView,
  type LlmRuntimeContext,
  type LlmView,
  type PackedLlmView,
  type ViewOptions,
} from './contextPacking.js';
import { repairToolCallPairs } from './historyRepair.js';
import { splitTurns } from './tokenEstimate.js';

export {
  ContextBudgetError,
} from './contextPacking.js';
export {
  collapseSupersededObservations,
  observationKey,
} from './observationLifecycle.js';
export type {
  ContextBudgetDiagnostics,
  ContextDropReason,
  LlmRuntimeContext,
  LlmView,
  PackedLlmView,
  ToolResultPacking,
  ViewOptions,
} from './contextPacking.js';
export { dropTrailingIncompleteTurn } from './historyRepair.js';

/**
 * 持有一段 Agent 会话的完整消息历史，并派生每轮可发送给模型的预算视图。
 *
 * `full` 是当前进程的完整协议视图；未完成回合的恢复游标由 RunStore 独立持有。观察折叠、
 * 运行时 Memory 与预算淘汰只存在于派生视图，不得反向污染历史。消息追加由 Kernel 串行
 * 驱动，assistant tool call 必须由对应的 tool result 补齐。
 */
export class Session {
  private full: ChatCompletionMessageParam[] = [];
  private readonly systemPrompt: string;
  /** 恢复后的首个模型请求是否仍需动态注入旧页面引用失效提示。 */
  private recoveryBoundaryActive: boolean;
  /** 活动 Run 恢复时重新读取的实时页面；只进入派生 Context，不写回历史。 */
  private recoveryObservation: { url: string; snapshot: string } | undefined;
  /** 增量保存游标；此前消息视为无需由当前 Session 实例再次追加。 */
  private persistedCount = 0;

  /**
   * 恢复时保留历史自带的 system prompt，使旧消息仍在其原始协议语境下解释；
   * 当前 prompt 只在旧数据缺少 system 消息时兜底。
   */
  private constructor(
    systemPrompt: string,
    restored?: ChatCompletionMessageParam[],
  ) {
    this.recoveryBoundaryActive = restored !== undefined;
    if (restored && restored.length > 0) {
      const storedSystem = restored.find((m) => m.role === 'system');
      const sys: ChatCompletionMessageParam = storedSystem ?? {
        role: 'system',
        content: systemPrompt,
      };
      this.systemPrompt =
        typeof sys.content === 'string' ? sys.content : systemPrompt;
      const nonSystem = restored.filter((m) => m.role !== 'system');
      this.full = repairToolCallPairs([sys, ...nonSystem]);
    } else {
      this.systemPrompt = systemPrompt;
      this.full.push({ role: 'system', content: systemPrompt });
    }
    this.persistedCount = this.full.length;
  }

  /** 创建仅含当前 system prompt、尚无用户回合的新会话。 */
  static create(systemPrompt: string): Session {
    return new Session(systemPrompt);
  }

  /**
   * 从存储层已容错解析的消息恢复会话，并再次修复旧数据中的 tool-call 配对。
   * 输入历史视为已经持久化，后续增量保存不会重复追加这些消息。
   */
  static restore(
    systemPrompt: string,
    messages: ChatCompletionMessageParam[],
  ): Session {
    return new Session(systemPrompt, messages);
  }

  /** 追加一个新用户回合的内存视图；RunStore 已在此调用前提交原始指令。 */
  addUser(content: string): void {
    this.full.push({ role: 'user', content });
  }

  /** 保存模型返回的原始 assistant 协议消息，包括尚待回答的 tool calls。 */
  addAssistant(message: ChatCompletionMessageParam): void {
    this.full.push(message);
  }

  /** 追加与指定 assistant tool call 配对的结果；调用方负责使用真实 call id。 */
  addToolResult(toolCallId: string, content: string): void {
    this.full.push({ role: 'tool', tool_call_id: toolCallId, content });
  }

  /** 为显式 Run resume 设置本进程的新页面边界；旧 ref 永不从历史恢复。 */
  setRecoveryObservation(observation: { url: string; snapshot: string }): void {
    this.recoveryObservation = observation;
  }

  /** 首个恢复模型请求消费页面边界后清除，避免后续轮次继续注入旧 snapshot。 */
  consumeRecoveryBoundary(): void {
    this.recoveryObservation = undefined;
    this.recoveryBoundaryActive = false;
  }

  /**
   * 为异常退出时悬空的 tool call 补齐失败结果。
   *
   * Chat API 会拒绝包含未回答 tool call 的整段历史。把失败写入历史后，下一轮
   * 才能让模型看到异常并恢复，而不是在请求到达模型前反复被协议校验拒绝。
   */
  completePendingToolCalls(content: string): number {
    const answered = new Set<string>();
    const pending: string[] = [];
    for (const message of this.full) {
      if (message.role === 'tool' && 'tool_call_id' in message) {
        answered.add(message.tool_call_id);
        continue;
      }
      if (message.role !== 'assistant' || !('tool_calls' in message) || !message.tool_calls) continue;
      for (const call of message.tool_calls) pending.push(call.id);
    }

    let completed = 0;
    for (const id of pending) {
      if (answered.has(id)) continue;
      this.addToolResult(id, content);
      answered.add(id);
      completed++;
    }
    return completed;
  }

  /** 返回内部全量历史引用，仅供测试和审视；生产调用方不得据此修改 Session。 */
  all(): ChatCompletionMessageParam[] {
    return this.full;
  }

  /** 返回可交给存储层的浅拷贝；packing 产生的临时上下文不在其中。 */
  snapshot(): ChatCompletionMessageParam[] {
    return [...this.full];
  }

  /** 返回已累积的用户回合数；system 和首个用户消息前的孤立消息不计入。 */
  turnCount(): number {
    return splitTurns(this.full).length;
  }

  /**
   * 取得增量保存游标之后的消息，但不在 I/O 成功前推进游标。
   */
  pendingAppend(): ChatCompletionMessageParam[] {
    return this.full.slice(this.persistedCount);
  }

  /** SessionStore 成功提交当前增量后推进保存游标。 */
  markPersisted(): void {
    this.persistedCount = this.full.length;
  }

  /**
   * 从持久历史派生兼容模型视图，绝不修改 `full`。
   *
   * 先折叠带失效 ref 的旧页面观察，再在超预算时淘汰最旧的完整回合；该顺序优先
   * 保证观察新鲜度，且避免为错误历史占用预算。此入口不计动态上下文和工具 schema。
   */
  viewForLlm(opts: ViewOptions): LlmView {
    return buildLlmView({
      messages: this.full,
      systemPrompt: this.systemPrompt,
      restored: this.recoveryBoundaryActive,
      recoveryObservation: this.recoveryObservation,
    }, opts);
  }

  /**
   * 在统一预算内组装历史、临时运行时上下文与工具 schema。
   * 最小协议集合放不下时抛出 `ContextBudgetError`，不会发送被截断的请求。
   */
  packForLlm(opts: ViewOptions, runtime: LlmRuntimeContext): PackedLlmView {
    return packLlmView({
      messages: this.full,
      systemPrompt: this.systemPrompt,
      restored: this.recoveryBoundaryActive,
      recoveryObservation: this.recoveryObservation,
    }, opts, runtime);
  }
}
