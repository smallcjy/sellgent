import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions';
import {
  estimateRequestTokens,
  estimateTokens,
  estimateToolTokens,
  splitTurns,
} from './tokenEstimate.js';

/** 裁剪结果：发往 LLM 的视图 + 是否发生过裁剪。 */
export interface LlmView {
  view: ChatCompletionMessageParam[];
  trimmed: boolean;
  /** 被折叠的过期观察条数（见 collapseSupersededObservations）。 */
  collapsed: number;
}

/** viewForLlm 的裁剪参数。 */
export interface ViewOptions {
  /** 上下文 token 预算（= 窗口 − 输出安全余量，见 config.ts）。 */
  budget: number;
  /** 至少保留最近回合数（兜底：即便单回合超预算也保，避免发空）。 */
  minKeepTurns: number;
  /** 字符折算系数（透传给 estimateTokens）。 */
  charsPerToken: number;
}

export type ContextDropReason =
  | 'insufficient_remaining_budget'
  | 'older_turn'
  | 'superseded_observation';

export interface ToolResultPacking {
  /** Full-to-small renderings. Every rendering must preserve whole semantic items. */
  variants: readonly string[];
  category: 'evidence' | 'knowledge';
  /** A conflict group or exact document cannot be represented by an empty fallback. */
  required?: boolean;
}

export interface LlmRuntimeContext {
  tools: readonly ChatCompletionTool[];
  template?: string;
  route?: string;
  standingPreference?: string;
  capabilityPrompts?: readonly string[];
  toolResults?: ReadonlyMap<string, ToolResultPacking>;
}

export interface ContextBudgetDiagnostics {
  budget: number;
  tokens: {
    system: number;
    currentUser: number;
    history: number;
    browserObservation: number;
    toolResult: number;
    template: number;
    route: number;
    standingPreference: number;
    evidence: number;
    capabilityPrompt: number;
    toolSchema: number;
    total: number;
  };
  dropped: Array<{ kind: string; count: number; reason: ContextDropReason }>;
  latestObservationPreserved: boolean;
  knowledgeCatalogueInjected: false;
}

export interface PackedLlmView {
  messages: ChatCompletionMessageParam[];
  tools: ChatCompletionTool[];
  diagnostics: ContextBudgetDiagnostics;
}

export class ContextBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContextBudgetError';
  }
}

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
    const estOpts = { charsPerToken: opts.charsPerToken };
    const { messages: lived, collapsed } = collapseSupersededObservations(this.full);
    const recoveryNote = this.restored ? resumedBrowserBoundary() : [];
    const view = insertAfterSystem(lived, recoveryNote);

    if (estimateTokens(view, estOpts) <= opts.budget) {
      return { view, trimmed: false, collapsed };
    }

    const turns = splitTurns(lived);
    const sys: ChatCompletionMessageParam = {
      role: 'system',
      content: this.systemPrompt,
    };
    const kept: ChatCompletionMessageParam[][] = [];
    let used = estimateTokens([sys, ...recoveryNote], estOpts);

    for (let i = turns.length - 1; i >= 0; i--) {
      const cost = estimateTokens(turns[i], estOpts);
      // 至少保留 minKeepTurns 个最近回合：即便单回合就超预算也保，避免发空。
      if (used + cost <= opts.budget || kept.length < opts.minKeepTurns) {
        kept.unshift(turns[i]);
        used += cost;
      } else {
        break;
      }
    }

    return {
      view: [sys, ...recoveryNote, ...kept.flat()],
      trimmed: kept.length < turns.length,
      collapsed,
    };
  }

  /**
   * Assemble the complete model request under one budget. Runtime context and
   * tool schemas are inputs here, so the kernel cannot append uncharged text
   * after history trimming.
   */
  packForLlm(opts: ViewOptions, runtime: LlmRuntimeContext): PackedLlmView {
    const est = { charsPerToken: opts.charsPerToken };
    const { messages: lived, collapsed } = collapseSupersededObservations(this.full);
    const turns = splitTurns(lived);
    const sys: ChatCompletionMessageParam = { role: 'system', content: this.systemPrompt };
    const recovery = this.restored ? resumedBrowserBoundary() : [];
    const callInfo = toolCallInfo(lived);
    const latestObservationId = latestPageObservationId(lived, callInfo);
    const latestObservationTurn = latestObservationId
      ? turns.findIndex((turn) => turn.some((message) => (
          message.role === 'tool'
          && 'tool_call_id' in message
          && message.tool_call_id === latestObservationId
        )))
      : -1;
    const currentTurn = turns.length - 1;
    const mandatoryTurns = new Set<number>();
    if (currentTurn >= 0) mandatoryTurns.add(currentTurn);
    if (latestObservationTurn >= 0) mandatoryTurns.add(latestObservationTurn);

    const selectedVariants = new Map<string, string>();
    for (const [id, packing] of runtime.toolResults ?? []) {
      const smallest = packing.variants.at(-1);
      if (smallest) selectedVariants.set(id, smallest);
    }

    const preparedTurns = turns.map((turn, index) => mandatoryTurns.has(index)
      ? prepareMandatoryTurn(turn, callInfo, latestObservationId, selectedVariants)
      : turn);
    const selectedOlder = new Set<number>();
    const runtimeMessages: Array<{ category: RuntimeCategory; message: ChatCompletionMessageParam }> = [];
    const tools = [...runtime.tools];

    const compose = (): ChatCompletionMessageParam[] => {
      const chosenTurns = preparedTurns.filter((_turn, index) => (
        mandatoryTurns.has(index) || selectedOlder.has(index)
      ));
      return [
        sys,
        ...recovery,
        ...runtimeMessages.map((item) => item.message),
        ...chosenTurns.flat(),
      ];
    };
    const total = () => estimateRequestTokens(compose(), tools, est);
    const fits = () => total() <= opts.budget;

    if (!fits()) {
      throw new ContextBudgetError(
        `The current instruction, tool protocol, and latest page observation need ${total()} tokens, over the ${opts.budget}-token turn budget. Read a smaller page region before continuing.`,
      );
    }

    const addRuntime = (
      category: RuntimeCategory,
      content: string | undefined,
      required: boolean,
    ): boolean => {
      if (!content) return true;
      const item = { category, message: { role: 'system' as const, content } };
      runtimeMessages.push(item);
      if (fits()) return true;
      runtimeMessages.pop();
      if (required) {
        throw new ContextBudgetError(
          `The explicitly requested ${category} does not fit intact in the ${opts.budget}-token turn budget. Nothing was sent to the model.`,
        );
      }
      return false;
    };

    // Page evidence is already in the mandatory transcript. Runtime context
    // consumes only what remains, without fixed percentage partitions.
    addRuntime('template', runtime.template, true);
    let droppedCapabilities = 0;
    for (const prompt of runtime.capabilityPrompts ?? []) {
      if (!addRuntime('capabilityPrompt', prompt, false)) droppedCapabilities++;
    }
    const routeKept = addRuntime('route', runtime.route, false);
    const preferenceKept = addRuntime('standingPreference', runtime.standingPreference, false);

    let droppedEvidence = 0;
    for (const [id, packing] of runtime.toolResults ?? []) {
      let selected = selectedVariants.get(id);
      for (const variant of packing.variants) {
        selectedVariants.set(id, variant);
        refreshPreparedTurns(preparedTurns, mandatoryTurns, turns, callInfo, latestObservationId, selectedVariants);
        if (fits()) {
          selected = variant;
          break;
        }
      }
      if (selected === undefined) {
        selectedVariants.delete(id);
        refreshPreparedTurns(preparedTurns, mandatoryTurns, turns, callInfo, latestObservationId, selectedVariants);
        if (packing.required) {
          throw new ContextBudgetError(
            `The ${packing.category} result does not fit intact in the ${opts.budget}-token turn budget. Nothing was sent to the model.`,
          );
        }
        droppedEvidence++;
      } else {
        selectedVariants.set(id, selected);
        refreshPreparedTurns(preparedTurns, mandatoryTurns, turns, callInfo, latestObservationId, selectedVariants);
        droppedEvidence += Math.max(
          0,
          evidenceItemCount(packing.variants[0] ?? '') - evidenceItemCount(selected),
        );
      }
    }

    let droppedOlderTurns = 0;
    for (let index = turns.length - 1; index >= 0; index--) {
      if (mandatoryTurns.has(index)) continue;
      selectedOlder.add(index);
      if (!fits()) {
        selectedOlder.delete(index);
        droppedOlderTurns++;
      }
    }

    const messages = compose();
    const latestObservationPreserved = !latestObservationId || messages.some((message) => (
      message.role === 'tool'
      && 'tool_call_id' in message
      && message.tool_call_id === latestObservationId
      && !String(message.content).startsWith('[older page observation omitted')
    ));
    const diagnostics = contextDiagnostics({
      budget: opts.budget,
      messages,
      tools,
      runtimeMessages,
      callInfo,
      latestObservationId,
      currentTurn: currentTurn >= 0 ? preparedTurns[currentTurn] : undefined,
      toolResults: runtime.toolResults,
      selectedVariants,
      collapsed,
      droppedOlderTurns,
      droppedCapabilities,
      droppedEvidence,
      routeDropped: Boolean(runtime.route) && !routeKept,
      preferenceDropped: Boolean(runtime.standingPreference) && !preferenceKept,
      latestObservationPreserved,
      charsPerToken: opts.charsPerToken,
    });
    return { messages, tools, diagnostics };
  }
}

type RuntimeCategory =
  | 'template'
  | 'route'
  | 'standingPreference'
  | 'capabilityPrompt';

interface ToolCallInfo {
  name: string;
  argv?: readonly string[];
}

function toolCallInfo(messages: readonly ChatCompletionMessageParam[]): Map<string, ToolCallInfo> {
  const info = new Map<string, ToolCallInfo>();
  for (const message of messages) {
    if (message.role !== 'assistant' || !('tool_calls' in message) || !message.tool_calls) continue;
    for (const call of message.tool_calls) {
      if (call.type !== 'function') continue;
      const argv = call.function.name === 'browser'
        ? parseCommandArgv(call.function.arguments)
        : undefined;
      info.set(call.id, {
        name: call.function.name,
        ...(argv ? { argv } : {}),
      });
    }
  }
  return info;
}

function latestPageObservationId(
  messages: readonly ChatCompletionMessageParam[],
  calls: ReadonlyMap<string, ToolCallInfo>,
): string | undefined {
  let latest: string | undefined;
  for (const message of messages) {
    if (message.role !== 'tool' || !('tool_call_id' in message)) continue;
    const argv = calls.get(message.tool_call_id)?.argv;
    if (argv && observationKey(argv)) latest = message.tool_call_id;
  }
  return latest;
}

function prepareMandatoryTurn(
  turn: readonly ChatCompletionMessageParam[],
  calls: ReadonlyMap<string, ToolCallInfo>,
  latestObservationId: string | undefined,
  variants: ReadonlyMap<string, string>,
): ChatCompletionMessageParam[] {
  return turn.map((message) => {
    if (message.role !== 'tool' || !('tool_call_id' in message)) return message;
    const replacement = variants.get(message.tool_call_id);
    if (replacement !== undefined) return { ...message, content: replacement };
    const argv = calls.get(message.tool_call_id)?.argv;
    if (argv && observationKey(argv) && message.tool_call_id !== latestObservationId) {
      return {
        ...message,
        content: '[older page observation omitted: a newer live page observation is preserved in this request.]',
      };
    }
    return message;
  });
}

function refreshPreparedTurns(
  prepared: ChatCompletionMessageParam[][],
  mandatory: ReadonlySet<number>,
  original: readonly ChatCompletionMessageParam[][],
  calls: ReadonlyMap<string, ToolCallInfo>,
  latestObservationId: string | undefined,
  variants: ReadonlyMap<string, string>,
): void {
  for (const index of mandatory) {
    const turn = original[index];
    if (turn) prepared[index] = prepareMandatoryTurn(turn, calls, latestObservationId, variants);
  }
}

function evidenceItemCount(content: string): number {
  return content.match(/^###\s+\S+/gmu)?.length ?? 0;
}

function contextDiagnostics(input: {
  budget: number;
  messages: ChatCompletionMessageParam[];
  tools: ChatCompletionTool[];
  runtimeMessages: Array<{ category: RuntimeCategory; message: ChatCompletionMessageParam }>;
  callInfo: ReadonlyMap<string, ToolCallInfo>;
  latestObservationId?: string;
  currentTurn?: readonly ChatCompletionMessageParam[];
  toolResults?: ReadonlyMap<string, ToolResultPacking>;
  selectedVariants: ReadonlyMap<string, string>;
  collapsed: number;
  droppedOlderTurns: number;
  droppedCapabilities: number;
  droppedEvidence: number;
  routeDropped: boolean;
  preferenceDropped: boolean;
  latestObservationPreserved: boolean;
  charsPerToken: number;
}): ContextBudgetDiagnostics {
  const est = { charsPerToken: input.charsPerToken };
  const runtimeTokens = (category: RuntimeCategory) => estimateTokens(
    input.runtimeMessages.filter((item) => item.category === category).map((item) => item.message),
    est,
  );
  const systemMessages = input.messages.filter((message, index) => (
    message.role === 'system'
    && (index === 0 || !input.runtimeMessages.some((item) => item.message === message))
  ));
  const currentUser = [...(input.currentTurn ?? [])].reverse().find((message) => message.role === 'user');
  const observationMessages = input.latestObservationId
    ? input.messages.filter((message) => (
        message.role === 'tool'
        && 'tool_call_id' in message
        && message.tool_call_id === input.latestObservationId
      ))
    : [];
  const evidenceIds = new Set(input.toolResults ? [...input.toolResults.entries()]
    .filter(([, packing]) => packing.category === 'evidence')
    .map(([id]) => id) : []);
  const evidenceMessages = input.messages.filter((message) => (
    message.role === 'tool'
    && 'tool_call_id' in message
    && evidenceIds.has(message.tool_call_id)
  ));
  const otherToolResults = input.messages.filter((message) => (
    message.role === 'tool'
    && 'tool_call_id' in message
    && message.tool_call_id !== input.latestObservationId
    && !evidenceIds.has(message.tool_call_id)
  ));
  const system = estimateTokens(systemMessages, est);
  const currentUserTokens = currentUser ? estimateTokens([currentUser], est) : 0;
  const browserObservation = estimateTokens(observationMessages, est);
  const toolResult = estimateTokens(otherToolResults, est);
  const template = runtimeTokens('template');
  const route = runtimeTokens('route');
  const standingPreference = runtimeTokens('standingPreference');
  const capabilityPrompt = runtimeTokens('capabilityPrompt');
  const evidence = estimateTokens(evidenceMessages, est);
  const toolSchema = estimateToolTokens(input.tools, est);
  const total = estimateRequestTokens(input.messages, input.tools, est);
  const assigned = system + currentUserTokens + browserObservation + toolResult
    + template + route + standingPreference + evidence + capabilityPrompt + toolSchema;
  const dropped: ContextBudgetDiagnostics['dropped'] = [];
  if (input.collapsed > 0) dropped.push({
    kind: 'superseded_observation', count: input.collapsed, reason: 'superseded_observation',
  });
  if (input.droppedOlderTurns > 0) dropped.push({
    kind: 'older_turn', count: input.droppedOlderTurns, reason: 'older_turn',
  });
  if (input.droppedCapabilities > 0) dropped.push({
    kind: 'capability_bundle', count: input.droppedCapabilities, reason: 'insufficient_remaining_budget',
  });
  if (input.droppedEvidence > 0) dropped.push({
    kind: 'evidence_item', count: input.droppedEvidence, reason: 'insufficient_remaining_budget',
  });
  if (input.routeDropped) dropped.push({
    kind: 'route', count: 1, reason: 'insufficient_remaining_budget',
  });
  if (input.preferenceDropped) dropped.push({
    kind: 'standing_preference', count: 1, reason: 'insufficient_remaining_budget',
  });
  return {
    budget: input.budget,
    tokens: {
      system,
      currentUser: currentUserTokens,
      history: Math.max(0, total - assigned),
      browserObservation,
      toolResult,
      template,
      route,
      standingPreference,
      evidence,
      capabilityPrompt,
      toolSchema,
      total,
    },
    dropped,
    latestObservationPreserved: input.latestObservationPreserved,
    knowledgeCatalogueInjected: false,
  };
}

/**
 * Normalise a transcript loaded from older versions that could persist an
 * interrupted tool call. Tool messages must immediately follow the assistant
 * message that issued them; moving known results there and synthesising a
 * failure for missing ones makes the protocol valid again without discarding
 * the user's later messages.
 */
function repairToolCallPairs(
  messages: ChatCompletionMessageParam[],
): ChatCompletionMessageParam[] {
  const results = new Map<string, ChatCompletionMessageParam>();
  for (const message of messages) {
    if (message.role === 'tool' && 'tool_call_id' in message && !results.has(message.tool_call_id)) {
      results.set(message.tool_call_id, message);
    }
  }

  const used = new Set<string>();
  const repaired: ChatCompletionMessageParam[] = [];
  for (const message of messages) {
    if (message.role === 'tool' && 'tool_call_id' in message) {
      // Tool results are emitted directly after their assistant instead.
      continue;
    }
    repaired.push(message);
    if (message.role !== 'assistant' || !('tool_calls' in message) || !message.tool_calls) continue;
    for (const call of message.tool_calls) {
      const result = results.get(call.id);
      if (result && !used.has(call.id)) {
        repaired.push(result);
        used.add(call.id);
      } else {
        repaired.push({
          role: 'tool',
          tool_call_id: call.id,
          content:
            'This tool call did not complete because an earlier turn stopped unexpectedly. Inspect the current page before deciding what to do next.',
        });
      }
    }
  }
  return repaired;
}

/**
 * A restored transcript describes a browser process that no longer exists.
 * This message is derived at read time rather than persisted, so it cannot
 * become a recursive part of the conversation or alter the saved history.
 */
function resumedBrowserBoundary(): ChatCompletionMessageParam[] {
  return [{
    role: 'system',
    content:
      'This conversation was resumed after the browser process ended. Any page observation or element reference from earlier turns may be stale. Before using an earlier reference or acting on the page, take a fresh snapshot of the current page. Do not continue an unfinished earlier action without a new user instruction.',
  }];
}

/** Add runtime-only context immediately after the stored system prompt. */
function insertAfterSystem(
  messages: ChatCompletionMessageParam[],
  extra: ChatCompletionMessageParam[],
): ChatCompletionMessageParam[] {
  if (extra.length === 0) return messages;
  const at = messages[0]?.role === 'system' ? 1 : 0;
  return [...messages.slice(0, at), ...extra, ...messages.slice(at)];
}

/**
 * 观察的生命周期：同一观察对象的旧版本，在新版本到达时折叠成一行索引。
 *
 * 为什么需要这一层，而滑动窗口不够
 * ---------------------------------
 * 这个产品的 tool result **就是页面本身**。一次商品后台 snapshot 上万字符，五轮
 * 就能打满窗口——别人的次要问题在这里是主要问题。
 *
 * 但真正的理由不是省 token，是**正确性**：`@eN` ref 是 session 全局的，每次
 * snapshot 重新分配。所以一份旧 snapshot 在新 snapshot 到达的那一刻，它的 ref
 * 就全死了。把五份都发给模型，等于给它四份带着死 ref 的地图，而它没有任何线索
 * 判断哪份还有效——这正是 `judge.ts` 里 `location` 那一类失败的来源之一。
 *
 * 滑动窗口答不了这个：它按**时间**淘汰（丢最旧的整回合），而失效是按**对象**发生的。
 * 丢最旧的回合可能丢掉唯一一次读到订单号的那次观察，同时留着三份过期快照。
 *
 * 身份取「产生这条观察的命令」，不取 URL
 * -------------------------------------
 * 因为 ref 失效与浏览器有没有换页无关：换了页的旧快照更没用。于是身份可以从
 * `full` 里已有的 `tool_calls` 纯函数推出——不新增持久化字段、不额外探一次页面、
 * 恢复路径免费正确。用 URL 反而要在 Session 里维护一个「浏览器现在在哪」的游标，
 * 而 click 可以在没有任何 navigate argv 的情况下换页，那个游标注定会错。
 *
 * 只折叠「页面渲染类」的读
 * ----------------------
 * 写操作的结果是历史事实（批准了什么、验证到什么），永不折叠。`get url`、
 * `is visible` 这类小而确定的读也不折叠——折叠它们省不下什么，却会丢掉一个事实。
 *
 * 已知的信息损失，以及为什么可接受
 * ------------------------------
 * 折叠掉的是**同一观察在更新版本里已经重新给出**的那部分。如果页面在两次观察之间
 * 变了、而那个旧值本身重要，旧值不在这里保存——它在三个更该保存它的地方：
 * 批准凭据的 before/after、审计日志、以及 assistant 自己写下的那句话（那三样都不
 * 参与折叠）。
 */

/** 会被折叠的观察形状：输出是「页面的一份渲染」的读命令。 */
const COLLAPSIBLE_SHAPES: ReadonlyArray<{
  /** 命令首词。 */
  verb: string;
  /** 需要匹配的第二个词；省略表示不看第二个词。 */
  sub?: string;
}> = [
  { verb: 'snapshot' },
  { verb: 'read' },
  { verb: 'diff', sub: 'snapshot' },
  { verb: 'get', sub: 'text' },
  { verb: 'get', sub: 'html' },
  { verb: 'get', sub: 'value' },
];

/**
 * 小于这个字符数的观察不折叠。
 *
 * 折叠一条 40 字符的结果省不下东西，却把一个事实换成一句「已被取代」。阈值存在的
 * 意义是让折叠只发生在它真正有收益的地方。
 */
const COLLAPSE_MIN_CHARS = 400;

/**
 * 一条观察的身份：verb + 第二个词 + 目标，flag 一律忽略。
 *
 * flag 忽略是有意的：`snapshot -i`（结构，带 ref）和 `snapshot`（全量树）是同一
 * 页面的两种披露层，后者到达时前者的 ref 同样已经失效。把它们当成两个对象，就会
 * 留下一份带死 ref 的快照。
 *
 * 返回 undefined = 这条命令不参与折叠。
 */
export function observationKey(argv: readonly string[]): string | undefined {
  const verb = argv[0]?.toLowerCase();
  if (!verb) return undefined;

  const words = argv.filter((a) => !a.startsWith('-')).map((a) => a.toLowerCase());
  const shape = COLLAPSIBLE_SHAPES.find(
    (s) => s.verb === verb && (s.sub === undefined || s.sub === words[1]),
  );
  if (!shape) return undefined;

  // 目标（`get text @e5` 里的 `@e5`）参与身份：读的是不同元素就是不同对象。
  const target = shape.sub ? words.slice(2) : words.slice(1);
  return [shape.verb, ...(shape.sub ? [shape.sub] : []), ...target].join(' ');
}

/** 折叠后留在视图里的那一行。 */
function collapsedLine(
  argv: readonly string[],
  originalChars: number,
  supersededBy: number,
): string {
  return (
    `[superseded observation: \`${argv.join(' ')}\` — ${originalChars} chars, ` +
    `re-observed later in this session (round ${supersededBy}). ` +
    `Its element refs are no longer valid; use the latest observation instead.]`
  );
}

/**
 * 把「同一身份、非最后一次」的观察结果换成索引行。纯函数，不改入参。
 *
 * 只动 role === 'tool' 的 content，消息条数和 tool_call_id 全部不变——协议合法性
 * 与「tool_call 与结果永不拆散」这条不变量都不受影响。
 */
export function collapseSupersededObservations(
  messages: ChatCompletionMessageParam[],
): { messages: ChatCompletionMessageParam[]; collapsed: number } {
  // tool_call_id → 它的 argv，从 assistant 消息里就地取。
  const argvById = new Map<string, readonly string[]>();
  // tool_call_id → 它在第几个回合（给索引行一个人能读的位置）。
  const roundById = new Map<string, number>();
  let round = 0;

  for (const m of messages) {
    if (m.role === 'user') round++;
    if (m.role !== 'assistant' || !('tool_calls' in m) || !m.tool_calls) continue;
    for (const tc of m.tool_calls) {
      if (tc.type !== 'function') continue;
      const argv = parseCommandArgv(tc.function.arguments);
      if (argv) {
        argvById.set(tc.id, argv);
        roundById.set(tc.id, round);
      }
    }
  }

  // 每个身份最后一次出现在哪个 tool_call_id 上。最后一次全文保留。
  const latestOfKey = new Map<string, string>();
  for (const m of messages) {
    if (m.role !== 'tool' || !('tool_call_id' in m)) continue;
    const argv = argvById.get(m.tool_call_id);
    if (!argv) continue;
    const key = observationKey(argv);
    if (key) latestOfKey.set(key, m.tool_call_id);
  }

  let collapsed = 0;
  const out = messages.map((m) => {
    if (m.role !== 'tool' || !('tool_call_id' in m)) return m;
    const argv = argvById.get(m.tool_call_id);
    if (!argv) return m;
    const key = observationKey(argv);
    if (!key) return m;
    if (latestOfKey.get(key) === m.tool_call_id) return m; // 最新的一份，留全文

    const content = typeof m.content === 'string' ? m.content : '';
    if (content.length < COLLAPSE_MIN_CHARS) return m;

    collapsed++;
    const supersededBy = roundById.get(latestOfKey.get(key)!) ?? 0;
    return { ...m, content: collapsedLine(argv, content.length, supersededBy) };
  });

  return { messages: out, collapsed };
}

/**
 * 从一次 browser tool call 的参数里取 argv。
 *
 * 参数形状由 `kernel/tools.ts` 定义（`{ command: string[], purpose }`）。取不到就
 * 返回 undefined，这条观察于是不参与折叠——朝「保留」失败，不朝「丢弃」失败。
 */
function parseCommandArgv(raw: string): readonly string[] | undefined {
  try {
    const args = JSON.parse(raw || '{}') as { command?: unknown };
    const command = args.command;
    if (
      Array.isArray(command) &&
      command.length > 0 &&
      command.every((p): p is string => typeof p === 'string')
    ) {
      return command;
    }
  } catch {
    /* 参数不是 JSON：不折叠 */
  }
  return undefined;
}

/**
 * 丢弃尾部「不成对」的回合。
 *
 * 逐行 parse 已把半截最后一行跳过；但若崩溃发生在「assistant 发了 tool_calls、
 * tool 结果还没全写完」之间，恢复出的尾部会是不成对回合（缺对应 tool 结果），
 * 直接发 LLM 会被 API 拒。故按回合校验：尾部回合若有 tool_call 缺对应结果，整回合丢弃
 * （按回合、不拆，从源头杜绝拆对）。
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
    turns.pop(); // 尾部回合不成对 → 整段丢
  }

  return [...systemMsgs, ...turns.flat()];
}
