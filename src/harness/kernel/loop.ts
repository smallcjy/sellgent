import { randomUUID } from 'node:crypto';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { LlmClient } from '../../runtime/llm/client.js';
import type { Session } from '../session/session.js';
import type { SessionStore } from '../session/sessionStore.js';
import type {
  Channel,
} from '../channel/channel.js';
import type { Perception } from '../perception/perception.js';
import type { OperationLog } from '../../runtime/logging/operationLog.js';
import type { Gate } from '../gate/gate.js';
import { isAbortError } from '../../runtime/interrupt.js';
import { PAGE_CAPABILITY_REGISTRY } from './tools.js';
import { CapabilityManager } from '../memory/capability/manager.js';
import { CapabilityRuntime } from '../memory/capability/runtime.js';
import { debugLog } from '../../runtime/logging/debug.js';
import type { MemoryPort } from '../memory/port.js';
import { EvidenceLifecycle } from './evidenceLifecycle.js';
import { KnowledgeToolExecutor } from './knowledgeExecution.js';
import { BrowserExecutor } from './browserExecution.js';
import { CapabilityExecutor } from './capabilityExecution.js';
import { ToolDispatcher, type Trajectory } from './toolDispatch.js';
import { OperationRecorder } from './operationRecorder.js';
import { RoundContext } from './roundContext.js';

/**
 * The kernel loop: observe → decide → act → observe → judge.
 *
 * Carried over deliberately from the old 796-line loop: multi-round
 * orchestration, abort propagation, the session-persistence hook, and the
 * context-budget call site. Left behind: the e-commerce system prompt, the
 * `executeRead` whose body was a `throw`, and the ~140 unreachable lines of
 * `executeWriteBatch`.
 *
 * What the loop does NOT do is decide whether a command may run. That belongs
 * to the channel, in one place. A loop that also classified would be a second
 * decision point, and two of them drift.
 */

export type StopReason = 'done' | 'blocked' | 'max_rounds' | 'aborted' | 'error';

export interface TurnResult {
  stopReason: StopReason;
  /** What the user is told. Absent when the turn was cut short. */
  summary?: string;
  rounds: number;
}

/** What the user sees while a turn runs. */
export interface KernelUI {
  onTextDelta(delta: string): void;
  /** One line of progress. The detail stays in the audit log. */
  onProgress(purpose: string, command: readonly string[]): void;
  /**
   * Optional: called after a tool completes, so the progress line can update
   * from ⏺ to ✓ (success) or ✗ (failure). Only fires when the line is still
   * the last thing printed — if a confirmation card or notice interrupted, the
   * update is skipped (rewriting would clobber unrelated output).
   */
  onProgressDone?(ok: boolean): void;
  /**
   * Post a notice to the user.
   *
   * `kind` shapes the visual weight:
   * - `'warning'` — intent failure or any unexpected-but-recoverable state.
   *   Rendered with a yellow ⚠ so it is unmissable; the user needs to act.
   * - `'error'`   — the turn ended on an unhandled exception. Red ✗.
   * - `'info'`    — background housekeeping failure (audit log, session save).
   *   Dim, no icon — worth mentioning, but not worth alarming.
   *
   * Default is `'info'` for backward compatibility with callers that have
   * not yet been updated.
   */
  onNotice(message: string, kind?: 'warning' | 'error' | 'info'): void;
}

export interface KernelDeps {
  llm: LlmClient;
  channel: Channel;
  gate: Gate;
  perception: Perception;
  sessionStore: SessionStore;
  log: OperationLog;
  ui: KernelUI;
  maxRounds: number;
  budget: number;
  minKeepTurns: number;
  charsPerToken: number;
  /**
   * Cross-session memory. Optional: without it the loop behaves exactly as
   * before, which is what the trace fixtures recorded.
   */
  memory?: MemoryPort;
}

export class Kernel {
  private readonly capabilityManager: CapabilityManager;
  private readonly capabilityRuntime: CapabilityRuntime;
  private readonly capabilityExecutor: CapabilityExecutor;
  private readonly browserExecutor: BrowserExecutor;
  private readonly operationRecorder: OperationRecorder;

  constructor(private readonly deps: KernelDeps) {
    this.capabilityRuntime = new CapabilityRuntime(deps.channel);
    this.capabilityManager = new CapabilityManager({
      runtime: this.capabilityRuntime,
      currentUrl: (signal) => deps.perception.currentUrl(signal),
      registry: PAGE_CAPABILITY_REGISTRY,
    });
    this.capabilityExecutor = new CapabilityExecutor({
      manager: this.capabilityManager,
      runtime: this.capabilityRuntime,
      gate: deps.gate,
      ui: deps.ui,
    });
    this.browserExecutor = new BrowserExecutor({
      channel: deps.channel,
      gate: deps.gate,
      perception: deps.perception,
      ui: deps.ui,
      recordTiming: debugRuntimeTiming,
    });
    this.operationRecorder = new OperationRecorder({
      log: deps.log,
      gate: deps.gate,
      ui: deps.ui,
    });
  }

  async runTurn(
    session: Session,
    instruction: string,
    signal?: AbortSignal,
    templateContext?: { name: string; data: string },
  ): Promise<TurnResult> {
    // A submitted instruction belongs to the conversation before any
    // turn-preparation I/O. Ctrl-C can arrive while a template or the knowledge
    // catalogue is loading; recording here means that interruption cannot make
    // the user's already-submitted message disappear from the next turn.
    session.addUser(instruction);

    let round = 0;
    const runId = randomUUID();
    const evidence = new EvidenceLifecycle(this.deps.memory);
    const knowledgeTools = new KnowledgeToolExecutor({
      memory: this.deps.memory,
      ui: this.deps.ui,
      recordTiming: debugRuntimeTiming,
    });
    const browser = this.browserExecutor;
    // Purposes rather than argv: the route is prose about where things are,
    // and `fill @e3 5499` says nothing a later session could use.
    const trajectory: Trajectory = { steps: [], writes: 0, knowledgeUsed: [] };
    const roundContext = new RoundContext({
      memory: this.deps.memory,
      capabilityManager: this.capabilityManager,
      ui: this.deps.ui,
      budget: this.deps.budget,
      minKeepTurns: this.deps.minKeepTurns,
      charsPerToken: this.deps.charsPerToken,
    });
    const template = await roundContext.resolveTemplate(templateContext, signal);
    if (!template.ok) {
      this.deps.ui.onNotice(template.reason, 'warning');
      return { stopReason: 'blocked', rounds: 0 };
    }
    const dispatcher = new ToolDispatcher({
      capabilityManager: this.capabilityManager,
      capabilityExecutor: this.capabilityExecutor,
      browser,
      knowledge: knowledgeTools,
      evidence,
      captureRouteArrival: Boolean(this.deps.memory?.offerRoute),
      ui: this.deps.ui,
      record: (parsed, outcome, rawInstruction, knowledgeUsed) => (
        this.operationRecorder.record(parsed, outcome, rawInstruction, knowledgeUsed)
      ),
    });

    try {
      while (round < this.deps.maxRounds) {
        if (signal?.aborted) return this.stop(session, 'aborted', round);
        round++;

        const prepared = await roundContext.prepare(
          session,
          instruction,
          round,
          template.text,
          evidence,
          signal,
        );
        if (!prepared.ok) {
          return this.stop(session, 'blocked', round, prepared.message);
        }
        const { disclosure, packed } = prepared;

        const agentStarted = Date.now();
        const agentRetriesBefore = llmRetryCount(this.deps.llm);
        const response = await this.deps.llm.chat(packed.messages, packed.tools, {
          ...(signal ? { signal } : {}),
          onTextDelta: (d) => this.deps.ui.onTextDelta(d),
        });
        debugRuntimeTiming({
          turnRunId: runId,
          stage: 'main_agent',
          round,
          durationMs: Date.now() - agentStarted,
          status: 'ok',
          providerRetries: llmRetryCount(this.deps.llm) - agentRetriesBefore,
        });
        evidence.recordUsed(
          response.text,
          response.toolCalls.map((call) => call.rawArguments),
        );
        session.addAssistant(response.raw);

        // No tool call means the model answered in prose. Treat that as the
        // end of the turn rather than nudging it toward `finish` — the user
        // already has their answer on screen.
        //
        // This is a `done` exit like the `finish` one below, and the common one:
        // a model that has finished usually just says so. Route offers have to
        // hang off both, or they only ever fire on the rarer path.
        if (response.toolCalls.length === 0) {
          const summary = response.text ?? undefined;
          await this.maybeOfferRoute(trajectory, instruction, summary, signal);
          return this.stop(session, 'done', round, summary);
        }

        const dispatched = await dispatcher.dispatch(
          response.toolCalls,
          disclosure.active,
          session,
          trajectory,
          instruction,
          runId,
          round,
          signal,
        );
        if (dispatched.kind === 'stop') {
          if (dispatched.outcome === 'done') {
            await this.maybeOfferRoute(
              trajectory,
              instruction,
              dispatched.summary,
              signal,
            );
          }
          return this.stop(
            session,
            dispatched.outcome,
            round,
            dispatched.summary,
          );
        }
      }
      return this.stop(session, 'max_rounds', round);
    } catch (error) {
      if (isAbortError(error)) {
        session.completePendingToolCalls(
          'This tool call was cancelled. Its effect is unknown; inspect the current page before doing anything else.',
        );
        return this.stop(session, 'aborted', round);
      }
      session.completePendingToolCalls(
        'This tool call did not complete because this turn stopped unexpectedly. Inspect the current page before deciding what to do next.',
      );
      this.deps.ui.onNotice(
        `This turn stopped on an error: ${error instanceof Error ? error.message : String(error)}`,
        'error',
      );
      return this.stop(session, 'error', round);
    }
  }

  /**
   * Offer a run that ended well as a route.
   *
   * Called from both `done` exits — prose and `finish` — because a model that
   * has finished usually just says so, and hanging this off `finish` alone means
   * it almost never fires.
   *
   * Only a run that actually changed something is offered: a pure browse has no
   * route in it, and asking there is noise. Never breaks a turn that already
   * succeeded — memory is an accelerant, not a dependency.
   */
  private async maybeOfferRoute(
    trajectory: Trajectory,
    instruction: string,
    summary: string | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.deps.memory?.offerRoute) return;
    if (trajectory.writes === 0) return;
    try {
      await this.deps.memory.offerRoute(
        {
          instruction,
          summary: summary ?? '',
          steps: trajectory.steps,
          writes: trajectory.writes,
          knowledgeUsed: trajectory.knowledgeUsed,
          ...(trajectory.snapshotBeforeLastWrite
            ? { snapshotBeforeLastWrite: trajectory.snapshotBeforeLastWrite }
            : {}),
          ...(trajectory.urlBeforeLastWrite
            ? { urlBeforeLastWrite: trajectory.urlBeforeLastWrite }
            : {}),
        },
        signal,
      );
    } catch {
      // Same rule as recall: memory is an accelerant, not a dependency.
    }
  }

  /** Persist this turn's new messages, then report. Append-only. */
  private async stop(
    session: Session,
    stopReason: StopReason,
    rounds: number,
    summary?: string,
  ): Promise<TurnResult> {
    const pending = session.pendingAppend();
    if (pending.length > 0) {
      try {
        await this.deps.sessionStore.append(pending);
      } catch {
        this.deps.ui.onNotice('This turn could not be saved to the session file.', 'info');
      }
    }
    return { stopReason, rounds, ...(summary ? { summary } : {}) };
  }

}

function debugRuntimeTiming(event: {
  turnRunId: string;
  retrievalRunId?: string;
  stage: 'browser' | 'controller' | 'main_agent';
  round: number;
  durationMs: number;
  status: string;
  parallel?: boolean;
  providerRetries?: number;
}): void {
  debugLog(`[runtime-timing] ${JSON.stringify({
    at: new Date().toISOString(),
    ...event,
  })}`);
}

function llmRetryCount(llm: LlmClient): number {
  return typeof llm.retryCount === 'number' && Number.isFinite(llm.retryCount)
    ? llm.retryCount
    : 0;
}

export type { ChatCompletionMessageParam };
