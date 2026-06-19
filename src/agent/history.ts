import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { estimateTokens, splitTurns } from './tokenEstimate.js';

/** 裁剪结果：发往 LLM 的视图 + 是否发生过裁剪（裁剪可见 NF-4.1）。 */
export interface LlmView {
  view: ChatCompletionMessageParam[];
  trimmed: boolean;
}

/** viewForLlm 的裁剪参数。 */
export interface ViewOptions {
  /** 上下文 token 预算（= 窗口 − 输出安全余量，见 config.ts）。 */
  budget: number;
  /** 至少保留最近回合数（兜底：即便单回合超预算也保，避免发空——NF-2.1）。 */
  minKeepTurns: number;
  /** 字符折算系数（透传给 estimateTokens）。 */
  charsPerToken: number;
}

/**
 * 有边界的会话状态对象（v0.0.4：由 v0.0.3 的裸 History 升级而来，实现计划 §4.1）。
 *
 * 职责：
 *  - 维护**全量会话历史** `full`（system + 历次回合），它是落盘对象、绝不被裁剪改动；
 *  - 提供**发往 LLM 的视图** `viewForLlm`：按 token 预算裁剪后的协议合法消息序列（纯函数，不改 full）；
 *  - 暴露 `snapshot` 供存储层落盘、`pendingAppend` 供循环每轮取「本轮新增」追加落盘。
 *
 * 关键不变量（守需求 §4.1）：
 *  1. 裁剪只作用于「发往 LLM 的视图」，`viewForLlm` 绝不 mutate `full`（NF-1.1）。
 *  2. 裁剪以「回合」为最小单元，tool_call 与其 tool 结果永不被拆散（NF-1.2）。
 *
 * 对循环的使用契约与 v0.0.3 一致（addUser / addAssistant / addToolResult / all），
 * 故循环对裁剪 / 持久化的内部细节无感（NF-7.3）。
 */
export class Session {
  private full: ChatCompletionMessageParam[] = [];
  private readonly systemPrompt: string;
  /** 落盘游标：full 中已落盘的消息数；append 之后前移（实现计划 §4.5）。 */
  private persistedCount = 0;

  private constructor(
    systemPrompt: string,
    restored?: ChatCompletionMessageParam[],
  ) {
    this.systemPrompt = systemPrompt;
    if (restored && restored.length > 0) {
      // 恢复路径：以当前 systemPrompt 为准（防版本间 system 变更），其余回合照恢复。
      const sys: ChatCompletionMessageParam = {
        role: 'system',
        content: systemPrompt,
      };
      const nonSystem = restored.filter((m) => m.role !== 'system');
      this.full = [sys, ...nonSystem];
    } else {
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
   * 以当前 systemPrompt 为准替换历史里的旧 system（实现计划 §4.4）。
   */
  static restore(
    systemPrompt: string,
    messages: ChatCompletionMessageParam[],
  ): Session {
    return new Session(systemPrompt, messages);
  }

  // ── v0.0.3 既有契约原样保留：循环对历史的使用方式不变（NF-7.3）──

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

  /** 全量历史（v0.0.3 兼容：测试 / 审视用；循环改走 viewForLlm，不再直接发它）。 */
  all(): ChatCompletionMessageParam[] {
    return this.full;
  }

  /** 全量历史快照，供 SessionStore 落盘（结构上不含凭证，NF-3.1 天然成立）。 */
  snapshot(): ChatCompletionMessageParam[] {
    return [...this.full];
  }

  /** 已累积的回合数（CLI 提示用，NF-4.1）。system 不计入。 */
  turnCount(): number {
    return splitTurns(this.full).length;
  }

  /**
   * 取「本轮新增、尚未落盘」的消息并前移落盘游标（实现计划 §4.5）。
   * 循环每轮结束调用一次，把返回值交给 SessionStore.append（append-only）。
   */
  pendingAppend(): ChatCompletionMessageParam[] {
    const pending = this.full.slice(this.persistedCount);
    this.persistedCount = this.full.length;
    return pending;
  }

  /**
   * 发往 LLM 的视图（裁剪发生处，纯函数，绝不改 full —— 不变量 1，实现计划 §4.1）。
   * 永保 system；从最近回合往早保留尽量多的「完整回合」，直到再加一个回合就超预算。
   * 按回合保留 / 丢弃 → tool_call 与结果天然成对（不变量 2，NF-1.2）。
   */
  viewForLlm(opts: ViewOptions): LlmView {
    const estOpts = { charsPerToken: opts.charsPerToken };
    if (estimateTokens(this.full, estOpts) <= opts.budget) {
      return { view: this.full, trimmed: false };
    }

    const turns = splitTurns(this.full);
    const sys: ChatCompletionMessageParam = {
      role: 'system',
      content: this.systemPrompt,
    };
    const kept: ChatCompletionMessageParam[][] = [];
    let used = estimateTokens([sys], estOpts);

    for (let i = turns.length - 1; i >= 0; i--) {
      const cost = estimateTokens(turns[i], estOpts);
      // 至少保留 minKeepTurns 个最近回合：即便单回合就超预算也保，避免发空
      // （NF-2.1 的实际含义是「不再因无脑累积溢出」，安全余量已留缓冲）。
      if (used + cost <= opts.budget || kept.length < opts.minKeepTurns) {
        kept.unshift(turns[i]);
        used += cost;
      } else {
        break;
      }
    }

    return {
      view: [sys, ...kept.flat()],
      trimmed: kept.length < turns.length,
    };
  }
}

/**
 * 丢弃尾部「不成对」的回合（实现计划 §4.4，协议安全 NF-2.2 / NF-1.2）。
 *
 * 逐行 parse 已把半截最后一行跳过；但若崩溃发生在「assistant 发了 tool_calls、
 * tool 结果还没全写完」之间，恢复出的尾部会是不成对回合（缺对应 tool 结果），
 * 直接发 LLM 会被 API 拒。故按回合校验：尾部回合若有 tool_call 缺对应结果，整回合丢弃
 * （按回合，不拆——从源头杜绝拆对，不引 claude-code 式逐块修复器）。
 */
export function dropTrailingIncompleteTurn(
  msgs: ChatCompletionMessageParam[],
): ChatCompletionMessageParam[] {
  const systemMsgs = msgs.filter((m) => m.role === 'system');
  const turns = splitTurns(msgs);

  while (turns.length > 0) {
    const last = turns[turns.length - 1];
    const needIds = new Set<string>();
    for (const m of last) {
      if (m.role === 'assistant' && 'tool_calls' in m && m.tool_calls) {
        for (const tc of m.tool_calls) needIds.add(tc.id);
      }
    }
    const haveIds = new Set<string>();
    for (const m of last) {
      if (m.role === 'tool' && 'tool_call_id' in m) {
        haveIds.add(m.tool_call_id);
      }
    }
    const complete = [...needIds].every((id) => haveIds.has(id));
    if (complete) break;
    turns.pop(); // 尾部回合不成对 → 整段丢（NF-2.2）
  }

  return [...systemMsgs, ...turns.flat()];
}
