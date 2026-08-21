import type {
  Channel,
  ChannelOutcome,
  VerifiedChannelOutcome,
} from '../channel/channel.js';
import { classify } from '../channel/verbs.js';
import type { DurablePlannedAction } from '../durable/actionPlan.js';
import { durableFactDigest } from '../durable/effectContract.js';
import { normalizeProgressFact } from '../durable/progressState.js';
import {
  type ChooseSpec,
  type Gate,
  type WriteLifecycle,
} from '../gate/gate.js';
import { renderVerdict } from '../gate/judge.js';
import { annotateColumns, resolveColumns } from '../perception/columnLabels.js';
import type { Perception } from '../perception/perception.js';
import type { DurableAction } from '../durable/run.js';
import { isParallelBrowserObservation } from './actionPlan.js';
import {
  compareAnchor,
  isScroll,
  readAnchor,
  scrollAnchor,
  type ScrollEffect,
} from '../perception/scrollEffect.js';

interface BrowserExecutionUI {
  onProgress(purpose: string, command: readonly string[]): void;
  onProgressDone?(ok: boolean): void;
  onNotice(message: string, kind?: 'warning' | 'error' | 'info'): void;
}

interface BrowserTiming {
  turnRunId: string;
  stage: 'browser';
  round: number;
  durationMs: number;
  status: string;
  parallel: boolean;
}

interface BrowserExecutionDeps {
  channel: Channel;
  gate: Gate;
  perception: Perception;
  ui: BrowserExecutionUI;
  recordTiming(event: BrowserTiming): void;
}

export interface BrowserReadResult {
  action: DurablePlannedAction;
  command: string[];
  purpose: string;
  outcome: ChannelOutcome;
}

type ParallelReadLifecycle = {
  started(action: DurablePlannedAction): Promise<void>;
  completed(result: BrowserReadResult): Promise<void>;
};

export interface BrowserCommandResult {
  outcome: ChannelOutcome | VerifiedChannelOutcome;
  scrollEffect?: ScrollEffect;
  arrival?: { snapshot: string; url: string };
  writes: number;
}

/** 工具事实提交时冻结的非敏感实时页面边界。 */
export type TaskEvidencePageBoundary = {
  urlDigest: string;
  structureDigest: string;
};

export interface AuthorizedBrowserCommandResult extends BrowserCommandResult {
  /** 旧 ref 已替换后的实际审计命令；解析失败时为语义目标占位。 */
  command: string[];
}

export interface BrowserBatchResult {
  purpose: string;
  outcomes: Awaited<ReturnType<Gate['requestBatchWrite']>>;
  content: string;
  arrival?: { snapshot: string; url: string };
  writes: number;
}

export interface BrowserChooseResult {
  command: string[];
  purpose: string;
  outcome: Awaited<ReturnType<Gate['requestChoose']>>;
  content: string;
  arrival?: { snapshot: string; url: string };
  writes: number;
}

/**
 * 将浏览器类 tool call 适配到 Channel/Gate，并补充进度、计时、列标签、scroll 效果和到达页证据。
 * 本层不复制准入规则：Channel 拒绝写命令后才转交 Gate，验证结论也沿用 Gate 返回值。
 */
export class BrowserExecutor {
  private lastRef: string | undefined;

  constructor(private readonly deps: BrowserExecutionDeps) {}

  /**
   * 只执行计划编译器明确放入同一 parallel-safe 波次的浏览器观察；导航与视口命令的
   * contract 是 serial，因此无法进入该入口。Channel 仍在实际执行时复核 read 分类。
   */
  async executeParallelReads(
    actions: readonly DurablePlannedAction[],
    turnRunId: string,
    round: number,
    lifecycle: ParallelReadLifecycle,
    signal?: AbortSignal,
  ): Promise<BrowserReadResult[]> {
    if (actions.length <= 1) {
      throw new Error('A parallel browser wave requires at least two actions.');
    }

    const reads: Omit<BrowserReadResult, 'outcome'>[] = [];
    for (const action of actions) {
      if (
        action.invocation.kind !== 'browser'
        || action.contract.risk !== 'pass_through'
        || action.contract.concurrency !== 'parallel_safe'
        || classify(action.invocation.command) !== 'read'
        || !isParallelBrowserObservation(action.invocation.command)
      ) {
        throw new Error(`Action ${action.callId} is not a parallel browser observation.`);
      }
      reads.push({
        action,
        command: action.invocation.command,
        purpose: action.invocation.purpose,
      });
    }

    return Promise.all(reads.map(async ({ action, command, purpose }) => {
      await lifecycle.started(action);
      const browserStarted = Date.now();
      this.deps.ui.onProgress(purpose, command);
      const outcome = await this.deps.channel.read(command, signal);
      await withColumnLabels(command, outcome, this.deps.perception, signal);
      exposeEmptyValue(command, outcome);
      const ok = outcome.kind === 'ran';
      this.deps.ui.onProgressDone?.(ok);
      this.deps.recordTiming({
        turnRunId,
        stage: 'browser',
        round,
        durationMs: Date.now() - browserStarted,
        status: ok ? 'ok' : 'error',
        parallel: true,
      });
      const result = { action, command, purpose, outcome };
      await lifecycle.completed(result);
      return result;
    }));
  }

  /**
   * 进程恢复后重新建立当前页面事实和 Gate witness。
   * 返回内容只进入本轮动态 Context；任何旧 snapshot ref 都不会被带入该边界。
   */
  async recoveryObservation(
    signal?: AbortSignal,
  ): Promise<{ url: string; snapshot: string } | undefined> {
    try {
      const structure = await this.deps.perception.structure(signal);
      const url = await this.deps.perception.currentUrl(signal);
      if (!url || structure.exitCode !== 0 || !structure.text.trim()) return undefined;
      await this.deps.gate.witnessPage(signal);
      return { url, snapshot: structure.text };
    } catch {
      return undefined;
    }
  }

  /**
   * 在外部工具事实之后读取稳定页面边界，并刷新后续写入使用的 Gate witness。
   *
   * @returns 页面在探查期间保持同一 URL 时的摘要；不可读或发生导航时返回 undefined。
   */
  async captureTaskEvidenceBoundary(
    signal?: AbortSignal,
  ): Promise<TaskEvidencePageBoundary | undefined> {
    try {
      const urlBefore = await this.deps.perception.currentUrl(signal);
      const structure = await this.deps.perception.structure(signal);
      const urlAfter = await this.deps.perception.currentUrl(signal);
      if (
        !urlBefore
        || urlBefore !== urlAfter
        || structure.exitCode !== 0
        || !structure.text.trim()
      ) return undefined;
      await this.deps.gate.witnessPage(signal);
      return {
        urlDigest: durableFactDigest(urlAfter),
        structureDigest: durableFactDigest(normalizeProgressFact(structure.text)),
      };
    } catch {
      return undefined;
    }
  }

  /**
   * 执行单条浏览器命令。读取直接进入 Channel；被识别为写入的拒绝结果才升级到 Gate。
   * snapshot 会刷新 ref witness，写入前可选捕获 route 到达页，返回值保留实际写入次数。
   */
  async execute(
    command: string[],
    purpose: string,
    captureArrival: boolean,
    turnRunId: string,
    round: number,
    signal?: AbortSignal,
    writeLifecycle?: WriteLifecycle,
  ): Promise<BrowserCommandResult> {
    this.deps.ui.onProgress(purpose, command);

    const targeted = lastElementRef(command);
    if (targeted) this.lastRef = targeted;

    const anchor = isScroll(command)
      ? scrollAnchor(command, this.lastRef)
      : undefined;
    const before = anchor
      ? await readAnchor(this.deps.perception, anchor, signal)
      : undefined;

    const browserStarted = Date.now();
    let outcome: ChannelOutcome | VerifiedChannelOutcome =
      await this.deps.channel.read(command, signal);

    let scrollEffect: ScrollEffect | undefined;
    if (anchor && outcome.kind === 'ran') {
      const after = await readAnchor(this.deps.perception, anchor, signal);
      scrollEffect = compareAnchor(before, after, anchor);
    }

    if (outcome.kind === 'ran' && isSnapshot(command)) {
      await this.deps.gate.witnessPage(signal);
    }
    await withColumnLabels(command, outcome, this.deps.perception, signal);
    exposeEmptyValue(command, outcome);

    let arrival: { snapshot: string; url: string } | undefined;
    let writes = 0;
    if (outcome.kind === 'refused' && outcome.reason === 'write_needs_approval') {
      if (captureArrival) arrival = await this.captureArrival(signal);
      outcome = await this.deps.gate.requestWrite(command, purpose, signal, writeLifecycle);
      writes = outcome.kind === 'ran' ? 1 : 0;
    }

    const verdict = outcome.kind === 'ran' && 'verdict' in outcome
      ? outcome.verdict
      : undefined;
    const ok = outcome.kind === 'ran' && (verdict == null || verdict.ok);
    this.deps.ui.onProgressDone?.(ok);
    this.deps.recordTiming({
      turnRunId,
      stage: 'browser',
      round,
      durationMs: Date.now() - browserStarted,
      status: ok ? 'ok' : 'error',
      parallel: false,
    });

    return {
      outcome,
      writes,
      ...(scrollEffect ? { scrollEffect } : {}),
      ...(arrival ? { arrival } : {}),
    };
  }

  /** 从 authorized checkpoint 执行单条写入，不再经过模型调用或用户确认。 */
  async executeAuthorized(
    action: DurableAction,
    originalCommand: string[],
    purpose: string,
    captureArrival: boolean,
    turnRunId: string,
    round: number,
    signal?: AbortSignal,
    lifecycle?: Pick<WriteLifecycle, 'dispatchStarted'>,
  ): Promise<AuthorizedBrowserCommandResult> {
    const target = action.target
      ? `${action.target.role}:${action.target.name || '(unnamed)'}`
      : '(unresolved target)';
    this.deps.ui.onProgress(purpose, [action.verb, target, ...originalCommand.slice(2)]);
    const arrival = captureArrival ? await this.captureArrival(signal) : undefined;
    const browserStarted = Date.now();
    const executed = await this.deps.gate.requestAuthorizedWrite(
      action,
      originalCommand,
      purpose,
      signal,
      lifecycle,
    );
    const freshTarget = executed.command[1];
    if (freshTarget && /^@?e\d+$/.test(freshTarget.trim())) {
      this.lastRef = freshTarget.trim();
    }
    const writes = executed.outcome.kind === 'ran' ? 1 : 0;
    const verdict = executed.outcome.kind === 'ran' ? executed.outcome.verdict : undefined;
    const ok = executed.outcome.kind === 'ran' && verdict?.ok === true;
    this.deps.ui.onProgressDone?.(ok);
    this.deps.recordTiming({
      turnRunId,
      stage: 'browser',
      round,
      durationMs: Date.now() - browserStarted,
      status: ok ? 'ok' : 'error',
      parallel: false,
    });
    return {
      command: executed.command,
      outcome: executed.outcome,
      writes,
      ...(arrival ? { arrival } : {}),
    };
  }

  async captureArrival(
    signal?: AbortSignal,
  ): Promise<{ snapshot: string; url: string } | undefined> {
    try {
      const structure = await this.deps.perception.structure(signal);
      const url = await this.deps.perception.currentUrl(signal);
      if (!structure.text.trim() || !url) return undefined;
      return { snapshot: structure.text, url };
    } catch {
      return undefined;
    }
  }

  /** 执行批量写并逐项呈现验证结果；writes 只统计真正到达浏览器的项目。 */
  async executeBatch(
    commands: ReadonlyArray<readonly string[]>,
    purpose: string | undefined,
    captureArrival: boolean,
    signal?: AbortSignal,
  ): Promise<BrowserBatchResult> {
    const batchPurpose = purpose || `batch ${commands.length} writes`;
    this.deps.ui.onProgress(batchPurpose, ['batch', `${commands.length}`]);
    const arrival = captureArrival ? await this.captureArrival(signal) : undefined;
    const outcomes = await this.deps.gate.requestBatchWrite(commands, purpose, signal);
    const writes = outcomes.filter((outcome) => outcome.kind === 'ran').length;
    const allOk = outcomes.every(
      (outcome) => outcome.kind === 'ran' && (outcome.verdict == null || outcome.verdict.ok),
    );
    this.deps.ui.onProgressDone?.(allOk);

    const content = outcomes.map((outcome, index) => {
      const target = commands[index]?.[1] ?? '?';
      if (outcome.kind === 'refused') {
        return `[${index + 1}] ${target}: refused — ${outcome.message}`;
      }
      const verdict = outcome.verdict
        ? renderVerdict(outcome.verdict)
        : renderResult(outcome.result);
      return `[${index + 1}] ${target}: ${verdict}`;
    }).join('\n\n');

    const intentFailures = outcomes.filter(
      (outcome) => outcome.kind === 'ran'
        && outcome.verdict?.ok === false
        && outcome.verdict.failure === 'intent',
    );
    if (intentFailures.length > 0) {
      this.deps.ui.onNotice(
        `${intentFailures.length} write(s) in the batch did not land as approved.`,
        'warning',
      );
    }

    return {
      purpose: batchPurpose,
      outcomes,
      content,
      writes,
      ...(arrival ? { arrival } : {}),
    };
  }

  /** 执行下拉复合写入，并把整段交互作为一次语义操作返回给 ToolDispatcher。 */
  async executeChoose(
    spec: ChooseSpec,
    purpose: string | undefined,
    captureArrival: boolean,
    signal?: AbortSignal,
  ): Promise<BrowserChooseResult> {
    const choosePurpose = purpose || `choose ${spec.option} from ${spec.trigger}`;
    this.deps.ui.onProgress(choosePurpose, ['choose', spec.option]);
    const arrival = captureArrival ? await this.captureArrival(signal) : undefined;
    const outcome = await this.deps.gate.requestChoose(spec, purpose, signal);
    const writes = outcome.kind === 'ran' ? 1 : 0;
    const ok = outcome.kind === 'ran' && (outcome.verdict == null || outcome.verdict.ok);
    this.deps.ui.onProgressDone?.(ok);

    const content = outcome.kind === 'refused'
      ? outcome.message
      : [
          renderResult(outcome.result),
          outcome.verdict ? renderVerdict(outcome.verdict) : '',
        ].filter(Boolean).join('\n\n');

    if (
      outcome.kind === 'ran'
      && outcome.verdict?.ok === false
      && outcome.verdict.failure === 'intent'
    ) {
      this.deps.ui.onNotice(
        `The page did not end up as approved: ${outcome.verdict.observed}.`,
        'warning',
      );
    }

    return {
      command: ['choose', spec.trigger, spec.option],
      purpose: choosePurpose,
      outcome,
      content,
      writes,
      ...(arrival ? { arrival } : {}),
    };
  }
}

function lastElementRef(command: readonly string[]): string | undefined {
  for (let index = command.length - 1; index >= 1; index--) {
    const candidate = command[index]?.trim();
    if (candidate && /^@?e\d+$/.test(candidate)) return candidate;
  }
  return undefined;
}

export function isSnapshot(command: readonly string[]): boolean {
  return command[0] === 'snapshot';
}

/** `get value` 的成功空 stdout 是确定的空字符串，不能向模型伪装成无观察结果。 */
function exposeEmptyValue(command: readonly string[], outcome: ChannelOutcome): void {
  if (
    outcome.kind !== 'ran'
    || command[0] !== 'get'
    || command[1] !== 'value'
    || outcome.result.exitCode !== 0
    || outcome.result.stdout.trim() !== ''
    || outcome.result.stderr.trim() !== ''
  ) return;
  outcome.result = { ...outcome.result, stdout: '(empty string)' };
}

export async function withColumnLabels(
  command: readonly string[],
  outcome: ChannelOutcome,
  perception: Perception,
  signal?: AbortSignal,
): Promise<void> {
  if (outcome.kind !== 'ran' || !isSnapshot(command)) return;
  try {
    const cells = await resolveColumns(outcome.result.stdout, perception, signal);
    if (cells.length === 0) return;
    outcome.result = {
      ...outcome.result,
      stdout: annotateColumns(outcome.result.stdout, cells),
    };
  } catch {
    // 几何列标注只是增强信息；失败时原始 snapshot 仍是可信页面事实，不能连带丢弃。
  }
}

export function renderResult(result: {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}): string {
  const parts: string[] = [];
  if (result.stdout.trim()) parts.push(result.stdout.trimEnd());
  if (result.stderr.trim()) parts.push(result.stderr.trimEnd());
  if (parts.length === 0) parts.push('(the command produced no output)');
  if (result.exitCode !== 0 && result.exitCode !== null) {
    parts.push(`(exit code ${result.exitCode})`);
  }
  return parts.join('\n');
}
