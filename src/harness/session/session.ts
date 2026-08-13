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
 * `full` 是内存中的权威历史；观察折叠、运行时 Memory 与预算淘汰只存在于派生视图，
 * 不得反向污染历史。消息追加由 Kernel 串行驱动，assistant tool call 必须由对应的
 * tool result 补齐，异常和恢复路径也维持这一协议不变量。
 */
export class Session {
  private full: ChatCompletionMessageParam[] = [];
  private readonly systemPrompt: string;
  /** 是否跨浏览器进程恢复；决定是否动态注入旧页面引用失效提示。 */
  private readonly restored: boolean;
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
    this.restored = Boolean(restored && restored.length > 0);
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

  /** 追加一个新用户回合的起点；持久化由 Kernel 在回合停止时统一触发。 */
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
   * 取得增量保存游标之后的消息，并立即前移游标。
   *
   * 调用方应紧接着执行 append-only 写入；若写入失败，本进程不会自动重试该增量，
   * 但 `full` 仍保留完整内存历史。
   */
  pendingAppend(): ChatCompletionMessageParam[] {
    const pending = this.full.slice(this.persistedCount);
    this.persistedCount = this.full.length;
    return pending;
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
      restored: this.restored,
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
      restored: this.restored,
    }, opts, runtime);
  }
}
