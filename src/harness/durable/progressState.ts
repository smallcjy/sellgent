import { createHash } from 'node:crypto';
import type { DurablePlannedAction } from './actionPlan.js';
import { completionEffectFrontier } from './completionFrontier.js';
import type {
  DurableAction,
  DurableModelRound,
  DurableRun,
  DurableToolResult,
} from '../session/sessionStore.js';

export const DURABLE_PROGRESS_FACT_LIMIT = 64;
export const DURABLE_PROGRESS_ROUND_LIMIT = 8;
export const DURABLE_PROGRESS_STALL_LIMIT = 3;

export type DurableProgressStopReason = 'no_progress' | 'livelock';

/** Progress policy 触发的持久化终止事实。 */
export type DurableProgressTerminal = {
  reason: DurableProgressStopReason;
  round: number;
  detectedAt: string;
};

/** 一轮关闭时由真实工具结果派生的 bounded progress 记录。 */
export type DurableProgressRound = {
  round: number;
  observedFactDigests: string[];
  novelFactDigests: string[];
  attemptDigest: string;
  frontierDigest: string;
  recordedAt: string;
};

/**
 * Run 的持久化进展账本。
 *
 * @remarks
 * `factDigests` 只保存外部事实摘要；模型文本、round、tool call ID 和临时 browser ref
 * 从不成为进展。两个数组均有硬上限，长期任务不会让 Run State 无界增长。
 */
export type DurableProgressState = {
  factDigests: string[];
  recentRounds: DurableProgressRound[];
  consecutiveNoProgressRounds: number;
  terminal?: DurableProgressTerminal;
};

/** Run 创建或读取旧 schema-1 数据时使用的空账本。 */
export function emptyDurableProgress(): DurableProgressState {
  return { factDigests: [], recentRounds: [], consecutiveNoProgressRounds: 0 };
}

/**
 * 返回连续停滞的结构化原因；同一 frontier 上重复同一 attempt 是更具体的 livelock。
 */
export function durableProgressStop(
  progress: DurableProgressState,
): { reason: DurableProgressStopReason; round: number; summary: string } | undefined {
  if (progress.consecutiveNoProgressRounds < DURABLE_PROGRESS_STALL_LIMIT) return undefined;
  const stalled = progress.recentRounds.slice(-DURABLE_PROGRESS_STALL_LIMIT);
  if (
    stalled.length < DURABLE_PROGRESS_STALL_LIMIT
    || stalled.some((round) => round.novelFactDigests.length > 0)
  ) return undefined;

  const first = stalled[0];
  const livelock = stalled.every((round) => (
    round.attemptDigest === first.attemptDigest
    && round.frontierDigest === first.frontierDigest
  ));
  return livelock
    ? {
        reason: 'livelock',
        round: stalled.at(-1)!.round,
        summary: 'The run repeated the same action against the same external state for 3 rounds without discovering a new fact. It stopped to avoid a livelock.',
      }
    : {
        reason: 'no_progress',
        round: stalled.at(-1)!.round,
        summary: 'The run completed 3 consecutive rounds without discovering a new external fact. It stopped to avoid unbounded work.',
      };
}

/** 由 durable ledger 派生、仅注入下一轮模型视图的停滞提醒。 */
export function durableProgressPrompt(progress: DurableProgressState): string {
  if (progress.terminal) return '';
  if (progress.consecutiveNoProgressRounds === 1) {
    return '[Run progress] The last completed round discovered no new external fact. Change approach or obtain genuinely new evidence instead of repeating the same attempt.';
  }
  if (progress.consecutiveNoProgressRounds === 2) {
    return '[Run progress] Two consecutive rounds discovered no new external fact. The next stagnant round will stop this run. Change strategy, or call report_blocked if a known external obstacle makes progress impossible.';
  }
  return '';
}

/**
 * 在模型轮次关闭的同一事务中更新进展账本。
 *
 * @returns 本轮记录；调用方可把摘要写入 checkpoint event，原始页面内容不会复制进账本。
 */
export function recordDurableRoundProgress(
  run: DurableRun,
  checkpoint: DurableModelRound,
  recordedAt: string,
): DurableProgressRound {
  const existing = run.progress.recentRounds.find((item) => item.round === checkpoint.round);
  if (existing) return existing;

  const observedFactDigests = externalFactDigests(run, checkpoint);
  const known = new Set(run.progress.factDigests);
  const novelFactDigests = observedFactDigests.filter((digest) => !known.has(digest));
  const factDigests = [...run.progress.factDigests];
  for (const digest of novelFactDigests) {
    known.add(digest);
    factDigests.push(digest);
  }
  run.progress.factDigests = factDigests.slice(-DURABLE_PROGRESS_FACT_LIMIT);

  const previous = run.progress.recentRounds.at(-1);
  const currentFrontier = frontierDigest(run, observedFactDigests);
  const round: DurableProgressRound = {
    round: checkpoint.round,
    observedFactDigests,
    novelFactDigests,
    attemptDigest: attemptDigest(checkpoint),
    frontierDigest: observedFactDigests.length > 0
      ? currentFrontier
      : previous?.frontierDigest ?? currentFrontier,
    recordedAt,
  };
  run.progress.recentRounds = [
    ...run.progress.recentRounds,
    round,
  ].slice(-DURABLE_PROGRESS_ROUND_LIMIT);
  run.progress.consecutiveNoProgressRounds = novelFactDigests.length > 0
    ? 0
    : run.progress.consecutiveNoProgressRounds + 1;
  return round;
}

/** 规范化外部事实，消除 transport nonce、临时 ref、执行 ID 与排版噪声。 */
export function normalizeProgressFact(value: string): string {
  return value
    .replace(/\bnonce=[A-Za-z0-9_-]+/g, 'nonce=*')
    .replace(/\bref=@?e\d+\b/g, 'ref=e')
    .replace(/@e\d+\b/g, '@e')
    .replace(/\bcall_[A-Za-z0-9_-]+\b/g, 'call_*')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi, 'uuid')
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g, 'timestamp')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 找出已用完“一次初读 + 一次复探”额度的只读计划调用。
 *
 * @remarks 只统计最近一次新外部事实之后真正完成的非 synthetic 调用；模型 purpose、call ID、
 * round 与临时 browser ref 不参与语义键。新事实会开启新探查 epoch，避免跨页面或状态变化误杀。
 * 当前批次按规范化顺序分配剩余额度，因此同批重复也不能越界。
 */
export function durableDuplicateReadCallIds(
  run: DurableRun,
  checkpoint: DurableModelRound,
): string[] {
  if (checkpoint.plan?.kind !== 'actions') return [];
  const epochStartRound = [...run.progress.recentRounds]
    .reverse()
    .find((item) => item.novelFactDigests.length > 0)?.round ?? 1;
  const completedCounts = new Map<string, number>();
  for (const previous of run.rounds) {
    if (
      previous.round < epochStartRound
      || previous.round >= checkpoint.round
      || previous.plan?.kind !== 'actions'
    ) continue;
    for (const action of previous.plan.actions) {
      const result = previous.toolResults[action.callId];
      if (
        action.contract.risk !== 'pass_through'
        || !result
        || result.synthetic
      ) continue;
      const digest = durableSemanticAttemptDigest(action);
      completedCounts.set(digest, (completedCounts.get(digest) ?? 0) + 1);
    }
  }
  for (const action of checkpoint.plan.actions) {
    const result = checkpoint.toolResults[action.callId];
    if (action.contract.risk !== 'pass_through' || !result || result.synthetic) continue;
    const digest = durableSemanticAttemptDigest(action);
    completedCounts.set(digest, (completedCounts.get(digest) ?? 0) + 1);
  }

  const scheduledCounts = new Map<string, number>();
  const duplicates: string[] = [];
  for (const action of checkpoint.plan.actions) {
    if (action.contract.risk !== 'pass_through' || checkpoint.toolResults[action.callId]) continue;
    const digest = durableSemanticAttemptDigest(action);
    const attempts = (completedCounts.get(digest) ?? 0) + (scheduledCounts.get(digest) ?? 0);
    if (attempts >= 2) {
      duplicates.push(action.callId);
    } else {
      scheduledCounts.set(digest, (scheduledCounts.get(digest) ?? 0) + 1);
    }
  }
  return duplicates;
}

/** 规范化计划调用的语义键；用于 Run 内重复读检测，不作为执行授权。 */
export function durableSemanticAttemptDigest(action: DurablePlannedAction): string {
  return progressDigest(`semantic-attempt:v1:${JSON.stringify({
    toolName: action.toolName,
    invocation: semanticInvocation(action),
  })}`);
}

function externalFactDigests(
  run: DurableRun,
  checkpoint: DurableModelRound,
): string[] {
  const digests: string[] = [];
  const seen = new Set<string>();
  for (const call of checkpoint.response.toolCalls) {
    const result = checkpoint.toolResults[call.id];
    if (!result) continue;
    const action = actionForTool(run, checkpoint.round, call.id);
    const fact = action ? actionFact(action) : toolFact(checkpoint, call.name, result);
    if (!fact) continue;
    const digest = progressDigest(`fact:v1:${fact}`);
    if (seen.has(digest)) continue;
    seen.add(digest);
    digests.push(digest);
  }
  return digests;
}

function actionFact(action: DurableAction | undefined): string | undefined {
  if (!action || (action.status !== 'verified' && action.status !== 'failed')) return undefined;
  return `action:${action.status}:${action.intentDigest}`;
}

function toolFact(
  checkpoint: DurableModelRound,
  toolName: string,
  result: DurableToolResult,
): string | undefined {
  if (
    result.synthetic
    || result.completion
    || result.stop
    || toolName === 'finish'
    || toolName === 'complete_task'
    || toolName === 'report_blocked'
    || toolName === 'request_input'
  ) {
    return undefined;
  }
  if (result.taskEvidence?.kind === 'browser_observation') {
    return `browser_observation:${result.taskEvidence.observationDigest}:`
      + `${result.taskEvidence.urlDigest}:${result.taskEvidence.structureDigest}`;
  }
  const builtIn = toolName === 'browser'
    || toolName === 'browser_batch'
    || toolName === 'browser_choose'
    || toolName === 'knowledge'
    || toolName === 'retrieve_evidence';
  const capability = checkpoint.capabilityBindings.some((binding) => binding.toolName === toolName);
  if (!builtIn && !capability) return undefined;
  const normalized = normalizeProgressFact(result.content);
  return normalized ? `tool:${toolName}:${normalized}` : undefined;
}

function semanticInvocation(action: DurablePlannedAction): unknown {
  const invocation = action.invocation;
  switch (invocation.kind) {
    case 'browser':
      return {
        kind: invocation.kind,
        command: invocation.command.map((part) => (
          /^@?e\d+$/.test(part.trim()) ? '@e' : part
        )),
      };
    case 'knowledge':
      return { kind: invocation.kind, name: invocation.name };
    case 'retrieve_evidence':
      return { kind: invocation.kind, query: invocation.query };
    case 'capability':
      return {
        kind: invocation.kind,
        toolName: invocation.toolName,
        capabilityId: invocation.capabilityId,
        fingerprint: invocation.fingerprint,
        input: canonicalSemanticValue(invocation.input),
      };
  }
}

function canonicalSemanticValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalSemanticValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonicalSemanticValue(item)]),
    );
  }
  return value;
}

function attemptDigest(checkpoint: DurableModelRound): string {
  const attempts = checkpoint.response.toolCalls.map((call) => ({
    name: call.name,
    arguments: canonicalArguments(call.rawArguments),
  }));
  return progressDigest(`attempt:v1:${JSON.stringify(attempts)}`);
}

function canonicalArguments(raw: string): unknown {
  try {
    return scrubAttemptValue(JSON.parse(raw || '{}'));
  } catch {
    return normalizeProgressFact(raw);
  }
}

function scrubAttemptValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrubAttemptValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== 'purpose' && key !== 'summary')
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, scrubAttemptValue(item)]),
    );
  }
  return typeof value === 'string' ? normalizeProgressFact(value) : value;
}

function frontierDigest(run: DurableRun, observedFactDigests: readonly string[]): string {
  const effects = completionEffectFrontier(run).map((action) => (
    `${action.status}:${action.intentDigest}`
  ));
  return progressDigest(`frontier:v1:${JSON.stringify({
    facts: [...observedFactDigests].sort(),
    effects,
  })}`);
}

function actionForTool(
  run: DurableRun,
  round: number,
  toolCallId: string,
): DurableAction | undefined {
  return Object.values(run.actions).find(
    (action) => action.round === round && action.toolCallId === toolCallId,
  );
}

function progressDigest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
