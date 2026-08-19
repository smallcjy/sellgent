import { createHash } from 'node:crypto';
import { completionEffectFrontier } from './completionFrontier.js';
import type {
  DurableAction,
  DurableModelRound,
  DurableRun,
  DurableToolResult,
} from '../session/sessionStore.js';

export const DURABLE_PROGRESS_FACT_LIMIT = 64;
export const DURABLE_PROGRESS_ROUND_LIMIT = 8;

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
};

/** Run 创建或读取旧 schema-1 数据时使用的空账本。 */
export function emptyDurableProgress(): DurableProgressState {
  return { factDigests: [], recentRounds: [], consecutiveNoProgressRounds: 0 };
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
    const fact = actionFact(action) ?? toolFact(checkpoint, call.name, result);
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
  if (result.synthetic || result.stop || toolName === 'finish') return undefined;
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
