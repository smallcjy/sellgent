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
import {
  collapseSupersededObservations,
  observationKey,
  parseCommandArgv,
} from './observationLifecycle.js';

/** 仅基于持久历史构造的兼容视图；新请求应优先使用包含运行时上下文的 `PackedLlmView`。 */
export interface LlmView {
  /** 保持 Chat API 消息协议完整的模型输入。 */
  view: ChatCompletionMessageParam[];
  /** 是否因预算丢弃过完整历史回合。 */
  trimmed: boolean;
  /** 被替换为失效索引行的旧页面观察数。 */
  collapsed: number;
}

/** Session 组装单轮模型输入时使用的预算策略。 */
export interface ViewOptions {
  /** 扣除输出安全余量后，整份请求可使用的 token 上限。 */
  budget: number;
  /** 兼容视图至少保留的最近回合数；可能因此容忍单回合超预算。 */
  minKeepTurns: number;
  /** 传给统一估算器的字符/token 比例。 */
  charsPerToken: number;
}

/** 诊断中记录的上下文淘汰原因；用于区分预算降级和页面观察失效。 */
export type ContextDropReason =
  | 'insufficient_remaining_budget'
  | 'older_turn'
  | 'superseded_observation';

/** 同一工具结果从完整到精简的原子候选表示。 */
export interface ToolResultPacking {
  /** 按信息量递减排序；packing 只能整项选用，不能截断候选字符串。 */
  variants: readonly string[];
  category: 'evidence' | 'knowledge';
  /** 为 true 时，所有候选都放不下必须中止请求，不能静默丢弃。 */
  required?: boolean;
}

/** 只对当前模型请求有效、不得写回 Session 的派生上下文。 */
export interface LlmRuntimeContext {
  tools: readonly ChatCompletionTool[];
  template?: string;
  route?: string;
  standingPreference?: string;
  capabilityPrompts?: readonly string[];
  toolResults?: ReadonlyMap<string, ToolResultPacking>;
}

/** 最终请求的预算归因与降级记录，用于观察 packing 决策而非持久化恢复。 */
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

/** 已完成预算裁剪、可直接交给模型客户端的单轮请求。 */
export interface PackedLlmView {
  messages: ChatCompletionMessageParam[];
  tools: ChatCompletionTool[];
  diagnostics: ContextBudgetDiagnostics;
}

/** 最小必需上下文或显式要求的原子内容无法完整装入预算。 */
export class ContextBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContextBudgetError';
  }
}

const TASK_EVIDENCE_ID_PATTERN = /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}:\d+:call_[A-Za-z0-9_-]+:task-evidence\b/giu;
const EXPIRED_TASK_EVIDENCE = '[expired Task evidence ID: obtain fresh evidence in the current Durable Run]';

/** Session 交给纯 packing 逻辑的持久状态快照。 */
interface SessionPackingState {
  messages: ChatCompletionMessageParam[];
  systemPrompt: string;
  restored: boolean;
  recoveryObservation?: { url: string; snapshot: string };
}

/**
 * 构造只包含持久历史的兼容视图：先折叠过期页面观察，超预算时再按完整回合从旧到新淘汰。
 * 该入口不计入动态 Prompt 和 tool schema；完整运行时请求应使用 packLlmView。
 */
export function buildLlmView(
  state: SessionPackingState,
  opts: ViewOptions): LlmView {
    const estOpts = { charsPerToken: opts.charsPerToken };
    const collapsedView = collapseSupersededObservations(state.messages);
    const lived = expireHistoricalTaskEvidence(collapsedView.messages);
    const { collapsed } = collapsedView;
    const recoveryNote = state.restored
      ? resumedBrowserBoundary(state.recoveryObservation)
      : [];
    const view = insertAfterSystem(lived, recoveryNote);

    if (estimateTokens(view, estOpts) <= opts.budget) {
      return { view, trimmed: false, collapsed };
    }

    const turns = splitTurns(lived);
    const sys: ChatCompletionMessageParam = {
      role: 'system',
      content: state.systemPrompt,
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
 * 在单一 token 预算内组装历史、最新页面事实、动态 Context、evidence 和 tool schema。
 * 当前用户回合与最新页面观察属于强制集合；其余内容按完整语义单元逐级降级，
 * 连最小强制集合也无法容纳时抛出 ContextBudgetError，绝不发送截断协议。
 */
export function packLlmView(
  state: SessionPackingState,
  opts: ViewOptions, runtime: LlmRuntimeContext): PackedLlmView {
    const est = { charsPerToken: opts.charsPerToken };
    const collapsedView = collapseSupersededObservations(state.messages);
    const lived = expireHistoricalTaskEvidence(collapsedView.messages);
    const { collapsed } = collapsedView;
    const turns = splitTurns(lived);
    const sys: ChatCompletionMessageParam = { role: 'system', content: state.systemPrompt };
    const recovery = state.restored
      ? resumedBrowserBoundary(state.recoveryObservation)
      : [];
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

    // 页面证据已包含在必保留历史中；运行时上下文只使用剩余预算，不预设固定比例。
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

type RuntimeCategory =
  | 'template'
  | 'route'
  | 'standingPreference'
  | 'capabilityPrompt';

function expireHistoricalTaskEvidence(
  messages: readonly ChatCompletionMessageParam[],
): ChatCompletionMessageParam[] {
  let currentUserIndex = -1;
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role !== 'user') continue;
    currentUserIndex = index;
    break;
  }
  if (currentUserIndex <= 0) return [...messages];
  return messages.map((message, index) => {
    if (index >= currentUserIndex) return message;
    const serialized = JSON.stringify(message);
    const expired = serialized.replace(TASK_EVIDENCE_ID_PATTERN, EXPIRED_TASK_EVIDENCE);
    return expired === serialized
      ? message
      : JSON.parse(expired) as ChatCompletionMessageParam;
  });
}

interface ToolCallInfo {
  name: string;
  argv?: readonly string[];
}

/** 从 assistant 消息重建工具调用索引，供结果消息识别观察类型与目标。 */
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

/** 查找最后一次可折叠页面观察；非浏览器工具结果不参与页面新鲜度判断。 */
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

/**
 * 为必保留回合选择工具结果变体，并把其中非最新的页面观察替换为失效占位符。
 * 替换只发生在派生请求中，不改写 Session 保存的历史事实。
 */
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

/** 工具结果候选变化后，重新生成受影响的必保留回合。 */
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

/** 按 evidence 渲染协议中的三级标题统计完整语义项数量。 */
function evidenceItemCount(content: string): number {
  return content.match(/^###\s+\S+/gmu)?.length ?? 0;
}

/** 按互斥类别归因最终请求成本，并记录被折叠或因预算舍弃的内容。 */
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
 * 恢复的会话描述的是已经结束的浏览器进程，其中的页面观察和 ref 可能失效。
 * 提示在读取时动态注入而不落盘，避免它递归进入会话并改变原始历史。
 */
function resumedBrowserBoundary(
  observation?: { url: string; snapshot: string },
): ChatCompletionMessageParam[] {
  if (observation) {
    return [{
      role: 'system',
      content: [
        'This task was explicitly resumed after a process restart. Reuse committed model and tool results as history, but do not trust any earlier browser element reference.',
        `Browser URL observed at recovery: ${observation.url}`,
        'Interactive snapshot observed at recovery:',
        observation.snapshot,
        'Only references from this recovery snapshot may be used. Replan from newer tool results whenever the page has changed since recovery.',
      ].join('\n\n'),
    }];
  }
  return [{
    role: 'system',
    content:
      'This conversation was resumed after the browser process ended. Any page observation or element reference from earlier turns may be stale. Before using an earlier reference or acting on the page, take a fresh snapshot of the current page. Do not continue an unfinished earlier action without a new user instruction.',
  }];
}

/** 将仅本轮有效的系统上下文插入首条持久 system 消息之后。 */
function insertAfterSystem(
  messages: ChatCompletionMessageParam[],
  extra: ChatCompletionMessageParam[],
): ChatCompletionMessageParam[] {
  if (extra.length === 0) return messages;
  const at = messages[0]?.role === 'system' ? 1 : 0;
  return [...messages.slice(0, at), ...extra, ...messages.slice(at)];
}
