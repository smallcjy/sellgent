import type { ToolCall } from '../../runtime/llm/types.js';
import type {
  Channel,
  ChannelOutcome,
  VerifiedChannelOutcome,
} from '../channel/channel.js';
import { classify } from '../channel/verbs.js';
import { type ChooseSpec, type Gate } from '../gate/gate.js';
import { renderVerdict } from '../gate/judge.js';
import { annotateColumns, resolveColumns } from '../perception/columnLabels.js';
import type { Perception } from '../perception/perception.js';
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

export class BrowserExecutor {
  private lastRef: string | undefined;

  constructor(private readonly deps: BrowserExecutionDeps) {}

  async executeParallelReads(
    calls: readonly ToolCall[],
    turnRunId: string,
    round: number,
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
      return { call, command, purpose, outcome };
    }));
  }

  async execute(
    command: string[],
    purpose: string,
    captureArrival: boolean,
    turnRunId: string,
    round: number,
    signal?: AbortSignal,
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
      writes = 1;
      outcome = await this.deps.gate.requestWrite(command, purpose, signal);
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
    // Geometry is an enhancement, never a precondition. The plain snapshot
    // is still a true account of the page.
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
