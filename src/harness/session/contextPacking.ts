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

interface SessionPackingState {
  messages: ChatCompletionMessageParam[];
  systemPrompt: string;
  restored: boolean;
}

export function buildLlmView(
  state: SessionPackingState,
  opts: ViewOptions): LlmView {
    const estOpts = { charsPerToken: opts.charsPerToken };
    const { messages: lived, collapsed } = collapseSupersededObservations(state.messages);
    const recoveryNote = state.restored ? resumedBrowserBoundary() : [];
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

export function packLlmView(
  state: SessionPackingState,
  opts: ViewOptions, runtime: LlmRuntimeContext): PackedLlmView {
    const est = { charsPerToken: opts.charsPerToken };
    const { messages: lived, collapsed } = collapseSupersededObservations(state.messages);
    const turns = splitTurns(lived);
    const sys: ChatCompletionMessageParam = { role: 'system', content: state.systemPrompt };
    const recovery = state.restored ? resumedBrowserBoundary() : [];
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
