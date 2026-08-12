import { randomUUID } from 'node:crypto';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { LlmClient } from '../../runtime/llm/client.js';
import { ContextBudgetError, type Session } from '../session/session.js';
import type { SessionStore } from '../session/sessionStore.js';
import type {
  Channel,
} from '../channel/channel.js';
import type { Perception } from '../perception/perception.js';
import type { OperationLog } from '../../runtime/logging/operationLog.js';
import type { Gate } from '../gate/gate.js';
import { isAbortError } from '../../runtime/interrupt.js';
import {
  PAGE_CAPABILITY_REGISTRY,
  toolsForCapabilities,
} from './tools.js';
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

interface RecalledContextState {
  memoryLoaded: boolean;
  standingPreference: string;
  route: string;
  routeApplied: boolean;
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

    // Templates resolve before the turn starts, not at the first injection
    // point. Injection happens from round two, by which time round one has
    // already navigated — so a template that cannot be run would be discovered
    // with the browser somewhere and the user believing their rules were
    // loaded. Resolved here, "cannot run" costs a re-typed command.
    let templateNotes = '';
    if (templateContext && this.deps.memory?.recallTemplate) {
      const resolved = await this.deps.memory.recallTemplate(
        templateContext.name,
        templateContext.data,
        signal,
      );
      if (!resolved.ok) {
        this.deps.ui.onNotice(resolved.reason, 'warning');
        return { stopReason: 'blocked', rounds: 0 };
      }
      templateNotes = resolved.text;
    }

    let round = 0;
    const runId = randomUUID();
    // Recalled once per turn and reused every round. Route validation remains
    // live until one applies because it depends on the page reached so far.
    const recalledContext: RecalledContextState = {
      memoryLoaded: false,
      standingPreference: '',
      route: '',
      routeApplied: false,
    };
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
    const dispatcher = new ToolDispatcher({
      capabilityManager: this.capabilityManager,
      capabilityExecutor: this.capabilityExecutor,
      browser,
      knowledge: knowledgeTools,
      evidence,
      memory: this.deps.memory,
      ui: this.deps.ui,
      record: (parsed, outcome, rawInstruction, knowledgeUsed) => (
        this.operationRecorder.record(parsed, outcome, rawInstruction, knowledgeUsed)
      ),
    });

    try {
      while (round < this.deps.maxRounds) {
        if (signal?.aborted) return this.stop(session, 'aborted', round);
        round++;

        // Recall once the browser is actually somewhere. Before that there is no
        // origin to key on — the first round is usually the navigation that
        // creates one — so the notes are fetched from round two onward and then
        // reused for the rest of the turn.
        //
        // They go into the view every round, not just the round they were
        // fetched: `viewForLlm` builds a fresh array each call, so anything
        // pushed onto one round's view is gone by the next. Injecting once meant
        // the notes were present for a single LLM call and absent for the
        // decision that actually mattered.
        //
        // Position is directly after the system prompt, not at the end. What the
        // user standing instructions are belongs with the other standing
        // instructions; appended after the whole transcript they read as the
        // least recent thing in the context.
        //
        // Into the view, never into the session: memory is derived state, and
        // writing it into history would persist it as conversation and feed it
        // back into itself on the next restore.
        if (this.deps.memory && round > 1) {
          if (!recalledContext.memoryLoaded) {
            recalledContext.memoryLoaded = true;
            recalledContext.standingPreference = await this.recall(instruction, signal);
          }


          // The route is re-asked every round, unlike the notes, because its
          // last gate is a question about the page as it stands now. Landmarks
          // are recorded at the destination, so on the round that merely opens
          // the site they do not resolve yet — "not there yet" and "expired"
          // look identical from one look, and only the first is worth retrying.
          //
          // Stops once applied: the route is directions to a place, and repeating
          // them after arrival is telling the model to start over.
          if (!recalledContext.routeApplied) {
            const hint = await this.recallRoute(instruction, signal);
            if (hint) {
              recalledContext.route = hint;
              recalledContext.routeApplied = true;
            }
          }

        }

        const disclosure = await this.capabilityManager.resolve(signal);
        const capabilities = disclosure.active.capabilities;
        const tools = toolsForCapabilities(capabilities);
        const capabilityIds = capabilities.map(({ id }) => id).join(', ');
        const capabilityRefs = capabilities.map(
          ({ id, fingerprint, source }) => `${id}#${fingerprint.slice(0, 12)} (${source})`,
        ).join(', ');
        const capabilityDiagnostics = disclosure.active.diagnostics.map(
          ({ directory, code, message }) => `${directory}: ${code} (${message})`,
        ).join(', ');
        debugLog(
          `Capability registry generation ${disclosure.active.registryGeneration} active: [${capabilityRefs}]; `
          + `lifecycle: generation ${disclosure.active.generation} ${disclosure.kind} `
          + `${disclosure.active.settling ? 'settling' : 'stable'}; `
          + `diagnostics: [${capabilityDiagnostics}]; `
          + `page capability prompts: [${capabilityIds}]; `
          + `LLM tools: ${tools.map((tool) => tool.function.name).join(', ')}`,
        );

        let packed;
        try {
          packed = session.packForLlm(
            {
              budget: this.deps.budget,
              minKeepTurns: this.deps.minKeepTurns,
              charsPerToken: this.deps.charsPerToken,
            },
            {
              tools,
              ...(templateNotes ? { template: templateNotes } : {}),
              ...(recalledContext.route ? { route: recalledContext.route } : {}),
              ...(recalledContext.standingPreference
                ? { standingPreference: recalledContext.standingPreference }
                : {}),
              capabilityPrompts: capabilities.map(({ prompt }) => prompt),
              toolResults: evidence.toolResults,
            },
          );
        } catch (error) {
          if (!(error instanceof ContextBudgetError)) throw error;
          this.deps.ui.onNotice(error.message, 'warning');
          return this.stop(session, 'blocked', round, error.message);
        }
        debugLog(`[context-budget] ${JSON.stringify(packed.diagnostics)}`);
        evidence.recordInjected(packed.messages);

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
   * Notes that apply to the current page, or '' when there are none.
   *
   * Never breaks a turn. Memory is an accelerant, not a dependency: if recall
   * fails the task still runs, exactly as it did before there was memory.
   */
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

  /**
   * The route hint for this instruction, or '' — including on failure.
   *
   * Same rule as `recall`: memory is an accelerant. A route that cannot be
   * fetched leaves the turn running exactly as it would have without one.
   */
  private async recallRoute(instruction: string, signal?: AbortSignal): Promise<string> {
    try {
      return (await this.deps.memory?.recallRoute?.(instruction, signal)) ?? '';
    } catch {
      return '';
    }
  }

  private async recall(request: string, signal?: AbortSignal): Promise<string> {
    try {
      return await this.deps.memory!.recallForCurrentPage(request, signal);
    } catch {
      return '';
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
