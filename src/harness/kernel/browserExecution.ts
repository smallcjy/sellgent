import type { ToolCall } from '../../runtime/llm/types.js';
import type {
  Channel,
  ChannelOutcome,
  VerifiedChannelOutcome,
} from '../channel/channel.js';
import { classify } from '../channel/verbs.js';
import {
  type ChooseSpec,
  type Gate,
  type WriteLifecycle,
} from '../gate/gate.js';
import { renderVerdict } from '../gate/judge.js';
import { annotateColumns, resolveColumns } from '../perception/columnLabels.js';
import type { Perception } from '../perception/perception.js';
import {
  durableFactDigest,
  type DurableAction,
  type DurableTargetIdentity,
} from '../session/sessionStore.js';
import {
  compareAnchor,
  isScroll,
  readAnchor,
  scrollAnchor,
  type ScrollEffect,
} from '../perception/scrollEffect.js';
import { BROWSER_TOOL_NAME } from './tools.js';
import { parseBrowserCall } from './toolProtocol.js';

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
  call: ToolCall;
  command: string[];
  purpose: string;
  outcome: ChannelOutcome;
}

type ParallelReadLifecycle = {
  started(call: ToolCall): Promise<void>;
  completed(result: BrowserReadResult): Promise<void>;
};

export interface BrowserCommandResult {
  outcome: ChannelOutcome | VerifiedChannelOutcome;
  scrollEffect?: ScrollEffect;
  arrival?: { snapshot: string; url: string };
  writes: number;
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

/** UNKNOWN action 在新鲜页面事实上的确定性收敛结果。 */
export type ActionReconciliationResult =
  | { status: 'verified'; content: string }
  | { status: 'recovery_required'; content: string };

/**
 * 将浏览器类 tool call 适配到 Channel/Gate，并补充进度、计时、列标签、scroll 效果和到达页证据。
 * 本层不复制准入规则：Channel 拒绝写命令后才转交 Gate，验证结论也沿用 Gate 返回值。
 */
export class BrowserExecutor {
  private lastRef: string | undefined;

  constructor(private readonly deps: BrowserExecutionDeps) {}

  /**
   * 并发资格沿用 Channel 的 read 分类并额外排除 scroll；该分类仍包含会移动页面或
   * Session 状态的导航命令，调用方不得据此推断操作无副作用。写入及混合工具保持串行。
   */
  async executeParallelReads(
    calls: readonly ToolCall[],
    turnRunId: string,
    round: number,
    lifecycle: ParallelReadLifecycle,
    signal?: AbortSignal,
  ): Promise<BrowserReadResult[] | undefined> {
    if (calls.length <= 1) return undefined;

    const reads: Omit<BrowserReadResult, 'outcome'>[] = [];
    for (const call of calls) {
      if (call.name !== BROWSER_TOOL_NAME) return undefined;
      const parsed = parseBrowserCall(call.rawArguments);
      if (!parsed.ok || classify(parsed.command) !== 'read' || isScroll(parsed.command)) {
        return undefined;
      }
      reads.push({ call, command: parsed.command, purpose: parsed.purpose });
    }

    return Promise.all(reads.map(async ({ call, command, purpose }) => {
      await lifecycle.started(call);
      const browserStarted = Date.now();
      this.deps.ui.onProgress(purpose, command);
      const outcome = await this.deps.channel.read(command, signal);
      await withColumnLabels(command, outcome, this.deps.perception, signal);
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
      const result = { call, command, purpose, outcome };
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
   * 用新页面上唯一的语义目标和实时值对账 UNKNOWN fill。
   *
   * @param action - 已恢复为 UNKNOWN 且不含旧 ref/明文值的 durable action。
   * @param signal - 取消新鲜页面观察的信号。
   * @returns 只有页面、目标和值摘要全部匹配才是 verified，其余均需人工恢复。
   * @remarks 该方法只执行 probe，绝不重放 action 中的浏览器写入。
   */
  async reconcileAction(
    action: DurableAction,
    signal?: AbortSignal,
  ): Promise<ActionReconciliationResult> {
    if (action.status !== 'unknown') {
      return recoveryRequired('The interrupted write is not in the UNKNOWN state.');
    }
    if (action.reconciliation.kind !== 'fill_value' || !action.target) {
      return recoveryRequired('This interrupted write has no automatic reconciliation contract.');
    }

    const url = await this.deps.perception.currentUrl(signal);
    if (!url || durableFactDigest(url) !== action.pageDigest) {
      return recoveryRequired('The live page no longer matches the page where the write was dispatched.');
    }

    const refs = action.target.column === undefined
      ? await this.deps.perception.refMap(signal)
      : await this.deps.perception.refMapWithColumns(signal);
    const matches = [...refs.entries()].filter(([, identity]) => (
      sameDurableIdentity(action.target!, identity)
    ));
    if (matches.length !== 1) {
      return recoveryRequired(
        matches.length === 0
          ? 'The write target is no longer present on the live page.'
          : 'The write target is ambiguous on the live page.',
      );
    }

    const [ref] = matches[0]!;
    const observed = await this.deps.perception.value(`@${ref}`, signal);
    if (observed.exitCode !== 0) {
      return recoveryRequired('The live value of the write target could not be read.');
    }
    if (durableFactDigest(observed.text) !== action.reconciliation.expectedValueDigest) {
      return recoveryRequired('The live value does not match the effect expected from the interrupted write.');
    }

    return {
      status: 'verified',
      content: 'Recovered write verified from the live page; the interrupted fill was not replayed.',
    };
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

    const targeted = command[1];
    if (targeted && /^@?e\d+$/.test(targeted.trim())) {
      this.lastRef = targeted.trim();
    }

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

function sameDurableIdentity(
  expected: DurableTargetIdentity,
  observed: DurableTargetIdentity,
): boolean {
  return expected.role === observed.role
    && expected.name === observed.name
    && (expected.column === undefined || expected.column === observed.column);
}

function recoveryRequired(content: string): ActionReconciliationResult {
  return { status: 'recovery_required', content };
}

export function isSnapshot(command: readonly string[]): boolean {
  return command[0] === 'snapshot';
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
