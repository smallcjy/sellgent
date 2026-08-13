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
 * 有边界的会话状态对象。
 *
 * 职责：
 *  - 维护**全量会话历史** `full`（system + 历次回合），它是落盘对象、绝不被裁剪改动；
 *  - 提供**发往 LLM 的视图** `viewForLlm`：按 token 预算裁剪后的协议合法消息序列（纯函数，不改 full）；
 *  - 暴露 `snapshot` 供存储层落盘、`pendingAppend` 供循环每轮取「本轮新增」追加落盘。
 *
 * 关键不变量：
 *  1. 裁剪只作用于「发往 LLM 的视图」，`viewForLlm` 绝不 mutate `full`。
 *  2. 裁剪以「回合」为最小单元，tool_call 与其 tool 结果永不被拆散。
 *
 * 循环对历史的使用方式（addUser / addAssistant / addToolResult / all）与裁剪、
 * 持久化的内部细节无关，互不影响。
 */
export class Session {
  private full: ChatCompletionMessageParam[] = [];
  private readonly systemPrompt: string;
  /** True only for a transcript loaded from disk into a new CLI process. */
  private readonly restored: boolean;
  /** 落盘游标：full 中已落盘的消息数；append 之后前移。 */
  private persistedCount = 0;

  private constructor(
    systemPrompt: string,
    restored?: ChatCompletionMessageParam[],
  ) {
    this.restored = Boolean(restored && restored.length > 0);
    if (restored && restored.length > 0) {
      // 恢复路径：保留会话自己存下来的 system prompt。
      //
      // 这里原本用当前 systemPrompt 覆盖历史里的那条，理由是「防版本间 system 变更」——
      // 但效果正好相反：一段历史是在旧 prompt 下产生的，用新 prompt 重放它，模型读到的
      // 规则和它当初依据的规则不是同一份。工具名换了、能力面收窄了，历史里的调用就变成
      // 了「按现在的规则不该发生的事」，而模型看不到这个落差。
      //
      // 恢复即忠于原样：存下来的 system 是这段历史的一部分。只有历史里根本没有 system
      // 时才用当前的兜底。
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
    // 恢复进来的历史视为「已落盘」，避免续接时把旧历史重复写盘。
    this.persistedCount = this.full.length;
  }

  /** 新建空会话（仅 system）。 */
  static create(systemPrompt: string): Session {
    return new Session(systemPrompt);
  }

  /**
   * 从盘恢复（messages 已由 SessionStore 逐行解析 + 尾部不成对回合丢弃）。
   * 保留历史里存下来的 system；历史无 system 时才用传入的 systemPrompt 兜底。
   */
  static restore(
    systemPrompt: string,
    messages: ChatCompletionMessageParam[],
  ): Session {
    return new Session(systemPrompt, messages);
  }

  // ── 以下方法维持不变，供循环使用 ──

  addUser(content: string): void {
    this.full.push({ role: 'user', content });
  }

  /** 追加 LLM 返回的原始 assistant message（含 tool_calls）。 */
  addAssistant(message: ChatCompletionMessageParam): void {
    this.full.push(message);
  }

  /** 追加工具结果，对应某次 tool_call。 */
  addToolResult(toolCallId: string, content: string): void {
    this.full.push({ role: 'tool', tool_call_id: toolCallId, content });
  }

  /**
   * Close any tool calls an unexpected turn exit left open.
   *
   * The chat API rejects a transcript with even one unanswered tool call, so
   * recording the failure is what lets the next user message recover instead
   * of repeatedly failing before the model can see it.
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

  /** 全量历史（测试 / 审视用；循环改走 viewForLlm，不再直接发它）。 */
  all(): ChatCompletionMessageParam[] {
    return this.full;
  }

  /** 全量历史快照，供 SessionStore 落盘（不含凭证）。 */
  snapshot(): ChatCompletionMessageParam[] {
    return [...this.full];
  }

  /** 已累积的回合数（CLI 提示用）。system 不计入。 */
  turnCount(): number {
    return splitTurns(this.full).length;
  }

  /**
   * 取「本轮新增、尚未落盘」的消息并前移落盘游标。
   * 循环每轮结束调用一次，把返回值交给 SessionStore.append（append-only）。
   */
  pendingAppend(): ChatCompletionMessageParam[] {
    const pending = this.full.slice(this.persistedCount);
    this.persistedCount = this.full.length;
    return pending;
  }

  /**
   * 发往 LLM 的视图（裁剪发生处，纯函数，绝不改 full）。
   *
   * 两级，顺序有意义：
   *
   *  1. **折叠过期观察**（生命周期）——同一观察对象的旧版本换成一行索引。
   *     无条件执行，不看预算：它首先是**正确性**修复，不是省 token 的手段。带死
   *     ref 的旧快照即便塞得进预算也不该发给模型（见 collapseSupersededObservations）。
   *  2. **按预算淘汰回合**（兜底）——折叠完还是超预算，才开始丢最旧的整回合。
   *
   * 反过来的顺序会先把可能仍有用的事实丢掉，再去压根本不该留的过期快照。
   */
  viewForLlm(opts: ViewOptions): LlmView {
    return buildLlmView({
      messages: this.full,
      systemPrompt: this.systemPrompt,
      restored: this.restored,
    }, opts);
  }

  /**
   * Assemble the complete model request under one budget. Runtime context and
   * tool schemas are inputs here, so the kernel cannot append uncharged text
   * after history trimming.
   */
  packForLlm(opts: ViewOptions, runtime: LlmRuntimeContext): PackedLlmView {
    return packLlmView({
      messages: this.full,
      systemPrompt: this.systemPrompt,
      restored: this.restored,
    }, opts, runtime);
  }
}
