import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { LlmClient } from '../llm/client.js';
import type { Session } from '../agent/history.js';
import type { SessionStore } from '../session/sessionStore.js';
import type { Channel, ChannelOutcome } from '../channel/channel.js';
import type { Perception } from '../perception/perception.js';
import type { OperationLog } from '../logging/operationLog.js';
import type { Gate } from '../gate/gate.js';
import { isAbortError } from '../agent/interrupt.js';
import { renderVerdict } from './judge.js';
import {
  BROWSER_TOOL_NAME,
  BROWSER_BATCH_TOOL_NAME,
  BROWSER_CHOOSE_TOOL_NAME,
  BROWSER_TABLE_SCAN_TOOL_NAME,
  BROWSER_TABLE_ENUMERATE_TOOL_NAME,
  BROWSER_TABLE_FILL_TEXT_TOOL_NAME,
  FINISH_TOOL_NAME,
  KNOWLEDGE_TOOL_NAME,
  CapabilityManager,
  capabilityForTool,
  toolsForCapabilities,
} from './tools.js';
import type { ChooseSpec } from '../gate/gate.js';
import { classify } from '../channel/verbs.js';
import { annotateColumns, resolveColumns } from '../perception/columnLabels.js';
import {
  compareAnchor,
  isScroll,
  readAnchor,
  renderScrollEffect,
  scrollAnchor,
  type ScrollEffect,
} from '../perception/scrollEffect.js';
import { debugLog } from '../logging/debug.js';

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

/**
 * A run that ended well, offered for keeping as a route.
 *
 * `snapshotBeforeLastWrite` is the evidence that matters: it is the page as it
 * was when the agent had arrived and was about to act, which is where the
 * landmarks proving "this is the right place" come from. Taken before the write
 * rather than after because the write may navigate away.
 */
export interface FinishedRun {
  instruction: string;
  summary: string;
  /** Purposes of the browser commands that ran, in order. */
  steps: readonly string[];
  /** How many writes went through the gate. Zero means there is no route here. */
  writes: number;
  snapshotBeforeLastWrite?: string;
  /** URL at that same moment, so a later check can reject a different page first. */
  urlBeforeLastWrite?: string;
  /**
   * Knowledge documents the model actually read during the run.
   *
   * Carried into distillation so the generated template references the
   * documents this run turned on, and only those. A reference earned by having
   * been used, rather than declared — a document nobody read is a document the
   * template has no business pointing at.
   */
  knowledgeUsed: readonly string[];
}

/** What one turn did, accumulated as it runs so a `done` exit can offer it. */
interface Trajectory {
  steps: string[];
  writes: number;
  snapshotBeforeLastWrite?: string;
  urlBeforeLastWrite?: string;
  /** Names of knowledge documents read this turn, in order, no duplicates. */
  knowledgeUsed: string[];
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

/**
 * What the kernel needs from memory, and nothing more.
 *
 * Narrow on purpose. The loop asks "what do you know about this page" and says
 * "the user corrected me"; it does not know about stores, files, or distillers.
 */
export interface MemoryPort {
  /** Notes that apply to the page the browser is on right now. */
  recallForCurrentPage(signal?: AbortSignal): Promise<string>;
  /**
   * A route for this request, if one is stored and code confirms the live page
   * still matches the one it was recorded on. Returns '' when there is none —
   * including when the page has moved on, which is not an error.
   */
  recallRoute?(request: string, signal?: AbortSignal): Promise<string>;
  /**
   * A task template invoked by name with user data.
   *
   * Templates are explicitly called (`/templateName <data>`), not recalled by
   * goal matching. Returns the rendered context, or a reason it cannot be run:
   * no such template, a knowledge reference that does not resolve, or knowledge
   * too large for the context budget.
   *
   * The failure is a value rather than an empty string because the caller has
   * to be able to stop. A template that silently renders to nothing leaves the
   * loop running an instruction that says "use the template" with no template
   * behind it, and the model fills that gap by inventing one.
   */
  recallTemplate?(
    templateName: string,
    data: string,
    signal?: AbortSignal,
  ): Promise<{ ok: true; text: string } | { ok: false; reason: string }>;
  /**
   * The catalogue of knowledge documents: names and sources, no bodies.
   *
   * Rendered into every round so the model knows what it could read. Returns ''
   * when the user keeps no documents.
   */
  knowledgeCatalogue?(): Promise<string>;
  /**
   * Read one knowledge document by name, for the `knowledge` tool.
   *
   * Returns the rendered document, or a reason it could not be read: no such
   * document, or the turn's knowledge budget already spent. Both come back as
   * tool results the model can act on.
   */
  loadKnowledge?(
    name: string,
    alreadyLoaded: readonly string[],
    signal?: AbortSignal,
  ): Promise<{ ok: true; text: string } | { ok: false; reason: string }>;
  /**
   * Offer a finished run for keeping as a route. The implementation asks the
   * user; the loop only reports that a run ended well and what it did.
   *
   * Awaited, unlike `observeCorrection`: it puts a question on screen, and a
   * prompt that appeared after the turn had visibly ended would be answered by
   * whatever the user was already typing.
   */
  offerRoute?(run: FinishedRun, signal?: AbortSignal): Promise<void>;
  /** Offer a correction for keeping. Implementations decide; failures are theirs to swallow. */
  observeCorrection(correction: string, proposed: string): void;
  /**
   * Mark the outcome of memories that were recalled this turn.
   *
   * Called when a turn ends, with the IDs of memories that were injected and
   * whether the turn succeeded or failed. This tracks which memories help and
   * which hurt.
   */
  markMemoryOutcomes?(memoryIds: string[], success: boolean): Promise<void>;
  /**
   * IDs of the memories (corrections, strategies, route) that were recalled and
   * injected so far this turn. Called just before `markMemoryOutcomes` so the
   * loop does not have to track injection state itself — the memory service
   * already knows what it handed back.
   */
  getRecalledMemoryIds?(): string[];
}

export class Kernel {
  /**
   * The last `@eN` the model acted on.
   *
   * A page-level scroll carries no selector, so there is nothing in the command
   * itself to measure. The element the model was last working with is the best
   * available stand-in: it is on the part of the page the model cares about, and
   * if the page scrolled, its viewport position moved. Undefined until the model
   * has targeted a ref, which only costs the check on a scroll issued before any
   * other action.
   */
  private lastRef: string | undefined;

  private readonly capabilityManager: CapabilityManager;

  constructor(private readonly deps: KernelDeps) {
    this.capabilityManager = new CapabilityManager({
      channel: deps.channel,
      currentUrl: (signal) => deps.perception.currentUrl(signal),
    });
  }

  async runTurn(
    session: Session,
    instruction: string,
    signal?: AbortSignal,
    templateContext?: { name: string; data: string },
  ): Promise<TurnResult> {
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

    // Fetched once per turn: the catalogue changes when the user edits their
    // documents, not while a task runs.
    let knowledgeCatalogue = '';
    if (this.deps.memory?.knowledgeCatalogue) {
      try {
        knowledgeCatalogue = await this.deps.memory.knowledgeCatalogue();
      } catch {
        // A catalogue that cannot be read costs the model a capability it
        // never had before this feature. The task still runs.
      }
    }

    session.addUser(instruction);
    let rounds = 0;
    // Recalled once per turn and reused every round. Recall costs a page read,
    // so it is not repeated; the notes themselves have to be re-inserted each
    // round because the view is rebuilt from scratch every time.
    let memoryInjected = false;
    let memoryNotes = '';
    // The route, once one has passed its landmark gate. Kept from then on so the
    // model is not handed directions again on the round after it followed them.
    let routeNotes = '';
    let routeApplied = false;

    // The trajectory, kept so a successful run can be offered as a route.
    // Purposes rather than argv: the route is prose about where things are, and
    // `fill @e3 5499` says nothing a later session could use.
    const trajectory: Trajectory = { steps: [], writes: 0, knowledgeUsed: [] };

    try {
      while (rounds < this.deps.maxRounds) {
        if (signal?.aborted) return this.stop(session, 'aborted', rounds, instruction, undefined, trajectory);
        rounds++;

        const { view } = session.viewForLlm({
          budget: this.deps.budget,
          minKeepTurns: this.deps.minKeepTurns,
          charsPerToken: this.deps.charsPerToken,
        });

        // The template goes in from round one, unlike everything below it. It
        // was resolved before the turn began and depends on nothing about the
        // page, so withholding it until round two would hide the field mappings
        // during the very navigation they describe.
        if (templateNotes) {
          const at = view[0]?.role === 'system' ? 1 : 0;
          view.splice(at, 0, { role: 'system' as const, content: templateNotes });
        }

        // The catalogue, likewise from round one and every round after. It is
        // names and sources only, so it stays small enough to repeat; what it
        // buys is that the model can discover a document it needs at any point
        // in the turn, including the first teaching run where no template
        // exists yet to reference one.
        if (knowledgeCatalogue) {
          const at = view[0]?.role === 'system' ? 1 : 0;
          view.splice(at, 0, { role: 'system' as const, content: knowledgeCatalogue });
        }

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
        if (this.deps.memory && rounds > 1) {
          if (!memoryInjected) {
            memoryInjected = true;
            memoryNotes = await this.recall(signal);
          }


          // The route is re-asked every round, unlike the notes, because its
          // last gate is a question about the page as it stands now. Landmarks
          // are recorded at the destination, so on the round that merely opens
          // the site they do not resolve yet — "not there yet" and "expired"
          // look identical from one look, and only the first is worth retrying.
          //
          // Stops once applied: the route is directions to a place, and repeating
          // them after arrival is telling the model to start over.
          if (!routeApplied) {
            const hint = await this.recallRoute(instruction, signal);
            if (hint) {
              routeNotes = hint;
              routeApplied = true;
            }
          }

          const extra = [routeNotes, memoryNotes].filter(Boolean);
          if (extra.length > 0) {
            const at = view[0]?.role === 'system' ? 1 : 0;
            view.splice(
              at,
              0,
              ...extra.map((content) => ({ role: 'system' as const, content })),
            );
          }
        }

        const disclosure = await this.capabilityManager.resolve(signal);
        const capabilities = disclosure.active.capabilities;
        if (capabilities.length > 0) {
          const at = view[0]?.role === 'system' ? 1 : 0;
          view.splice(
            at,
            0,
            ...capabilities.map(({ prompt }) => ({ role: 'system' as const, content: prompt })),
          );
        }
        const tools = toolsForCapabilities(capabilities);
        const capabilityIds = capabilities.map(({ id }) => id).join(', ');
        const capabilityRefs = capabilities.map(
          ({ id, version, source }) => `${id}@${version} (${source})`,
        ).join(', ');
        debugLog(
          `Capability registry active: [${capabilityRefs}]; `
          + `lifecycle: generation ${disclosure.active.generation} ${disclosure.kind} `
          + `${disclosure.active.settling ? 'settling' : 'stable'}; `
          + `page capability prompts: [${capabilityIds}]; `
          + `LLM tools: ${tools.map((tool) => tool.function.name).join(', ')}`,
        );

        const response = await this.deps.llm.chat(view, tools, {
          ...(signal ? { signal } : {}),
          onTextDelta: (d) => this.deps.ui.onTextDelta(d),
        });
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
          return this.stop(session, 'done', rounds, instruction, summary, trajectory);
        }

        // Concurrent reads — when every call in this response is a browser read,
        // run them in parallel instead of in sequence. Reads are independent: each
        // spawns its own subprocess against the same session, and reading does not
        // change page state, so no ordering contract exists between them.
        //
        // The fast path requires all calls to be browser reads; the single-call
        // common case falls through to the sequential loop below (same semantics,
        // no overhead). Mixed batches (any write, finish, or error) also fall
        // through — writes need the gate's sequential card-and-credential flow and
        // cannot be parallelised.
        if (response.toolCalls.length > 1) {
          const reads: {
            call: (typeof response.toolCalls)[number];
            command: string[];
            purpose: string;
          }[] = [];
          let allReads = true;

          for (const call of response.toolCalls) {
            if (call.name !== BROWSER_TOOL_NAME) {
              allReads = false;
              break;
            }
            const p = parseBrowserCall(call.rawArguments);
            if (!p.ok) {
              allReads = false;
              break;
            }
            if (classify(p.command) !== 'read') {
              allReads = false;
              break;
            }
            // A scroll moves the page, so it is not independent of the reads
            // beside it and its own effect has to be measured before and after.
            // Both rule it out of the parallel batch; it takes the sequential
            // path below, where that measurement happens.
            if (isScroll(p.command)) {
              allReads = false;
              break;
            }
            reads.push({ call, command: p.command, purpose: p.purpose });
          }

          if (allReads) {
            const settled = await Promise.all(
              reads.map(async ({ call, command, purpose }) => {
                this.deps.ui.onProgress(purpose, command);
                const outcome = await this.deps.channel.read(command, signal);
                await withColumnLabels(command, outcome, this.deps.perception, signal);
                const ok =
                  outcome.kind === 'ran' && (outcome.verdict == null || outcome.verdict.ok);
                this.deps.ui.onProgressDone?.(ok);
                return { call, command, purpose, outcome };
              }),
            );

            for (const { call, command, purpose, outcome } of settled) {
              this.capabilityManager.observe(command, outcome);
              await this.record({ command, purpose }, outcome, instruction, trajectory.knowledgeUsed);
              session.addToolResult(
                call.id,
                outcome.kind === 'refused'
                  ? outcome.message
                  : [
                      renderResult(outcome.result),
                      outcome.verdict ? renderVerdict(outcome.verdict) : '',
                    ]
                      .filter(Boolean)
                      .join('\n\n'),
              );
              if (outcome.kind === 'ran' && outcome.verdict?.ok === false) {
                if (outcome.verdict.failure === 'intent') {
                  this.deps.ui.onNotice(
                    `The page did not end up as approved: ${outcome.verdict.observed}.`,
                    'warning',
                  );
                }
              }
            }

            continue; // All results added; fetch the next LLM response.
          }
        }

        for (const call of response.toolCalls) {
          // Tool availability is a model affordance, not authority. Re-check
          // the live page at dispatch so a navigation in the same response, or
          // a hallucinated tool name, cannot run a stale page capability.
          const capability = capabilityForTool(call.name);
          if (
            capability
            && !(await this.capabilityManager.allows(disclosure.active, call.name, signal))
          ) {
            session.addToolResult(
              call.id,
              `The ${capability.id} page capability is not active on the current page. Navigate to a page where it is supported, then inspect it before trying again.`,
            );
            continue;
          }

          if (call.name === FINISH_TOOL_NAME) {
            const { outcome, summary } = parseFinish(call.rawArguments);
            session.addToolResult(call.id, 'acknowledged');
            if (outcome === 'done') {
              await this.maybeOfferRoute(trajectory, instruction, summary, signal);
            }
            return this.stop(session, outcome, rounds, instruction, summary, trajectory);
          }

          if (call.name === KNOWLEDGE_TOOL_NAME) {
            const name = parseKnowledgeCall(call.rawArguments);
            if (!name) {
              session.addToolResult(
                call.id,
                'Pass the document name as {"name": "..."}, exactly as it appears in the catalogue.',
              );
              continue;
            }

            if (!this.deps.memory?.loadKnowledge) {
              session.addToolResult(call.id, 'No knowledge documents are available.');
              continue;
            }

            this.deps.ui.onProgress(`Read the ${name} document`, ['knowledge', name]);
            const loaded = await this.deps.memory.loadKnowledge(
              name,
              trajectory.knowledgeUsed,
              signal,
            );
            this.deps.ui.onProgressDone?.(loaded.ok);

            if (!loaded.ok) {
              // The refusal goes back as the tool result rather than ending the
              // turn: a document the model guessed wrong about is recoverable —
              // it can pick another or carry on without one. Unlike a template
              // reference, nothing here was promised to the user.
              session.addToolResult(call.id, loaded.reason);
              continue;
            }

            if (!trajectory.knowledgeUsed.includes(name)) {
              trajectory.knowledgeUsed.push(name);
            }
            session.addToolResult(call.id, loaded.text);
            continue;
          }

          if (call.name === BROWSER_TABLE_SCAN_TOOL_NAME) {
            if (!parseEmptyToolCall(call.rawArguments)) {
              session.addToolResult(call.id, 'browser_table_scan does not take arguments. Call it with {}.');
              continue;
            }

            const purpose = 'Scan the editable table';
            const command = ['table-scan'];
            this.deps.ui.onProgress(purpose, command);
            trajectory.steps.push(purpose);
            const outcome = await this.deps.channel.inspectTable(signal);
            const ok = outcome.kind === 'ran' && outcome.result.exitCode === 0;
            this.deps.ui.onProgressDone?.(ok);
            await this.record({ command, purpose }, outcome, instruction, trajectory.knowledgeUsed);
            session.addToolResult(
              call.id,
              outcome.kind === 'refused' ? outcome.message : renderResult(outcome.result),
            );
            continue;
          }

          if (call.name === BROWSER_TABLE_ENUMERATE_TOOL_NAME) {
            if (!parseEmptyToolCall(call.rawArguments)) {
              session.addToolResult(call.id, 'browser_table_enumerate does not take arguments. Call it with {}.');
              continue;
            }

            const purpose = 'Enumerate every table window';
            const command = ['table-enumerate'];
            this.deps.ui.onProgress(purpose, command);
            trajectory.steps.push(purpose);
            const outcome = await this.deps.channel.enumerateTable(signal);
            const ok = outcome.kind === 'ran' && outcome.result.exitCode === 0;
            this.deps.ui.onProgressDone?.(ok);
            if (capability) {
              await this.capabilityManager.recordVerifiedOperation(
                capability,
                call.name,
                outcome,
              );
            }
            await this.record({ command, purpose }, outcome, instruction, trajectory.knowledgeUsed);
            session.addToolResult(
              call.id,
              outcome.kind === 'refused' ? outcome.message : renderResult(outcome.result),
            );
            continue;
          }

          if (call.name === BROWSER_TABLE_FILL_TEXT_TOOL_NAME) {
            const parsed = parseTableFillTextCall(call.rawArguments);
            if (!parsed.ok) {
              session.addToolResult(call.id, parsed.message);
              continue;
            }

            const purpose = parsed.purpose || 'Fill text fields across the table';
            const command = ['table-fill-text'];
            this.deps.ui.onProgress(purpose, command);
            trajectory.steps.push(purpose);
            const outcome = await this.deps.gate.requestTableTextFill(parsed.spec, purpose, signal);
            if (outcome.kind === 'ran') trajectory.writes++;
            if (outcome.kind === 'ran') this.capabilityManager.invalidate();
            const ok = outcome.kind === 'ran' && (outcome.verdict == null || outcome.verdict.ok);
            this.deps.ui.onProgressDone?.(ok);
            await this.record({ command, purpose }, outcome, instruction, trajectory.knowledgeUsed);
            session.addToolResult(
              call.id,
              outcome.kind === 'refused'
                ? outcome.message
                : [renderResult(outcome.result), outcome.verdict ? renderVerdict(outcome.verdict) : '']
                    .filter(Boolean)
                    .join('\n\n'),
            );
            continue;
          }

          if (call.name === BROWSER_BATCH_TOOL_NAME) {
            const parsed = parseBrowserBatchCall(call.rawArguments);
            if (!parsed.ok) {
              session.addToolResult(call.id, parsed.message);
              continue;
            }

            const batchPurpose = parsed.purpose || `batch ${parsed.commands.length} writes`;
            this.deps.ui.onProgress(batchPurpose, ['batch', `${parsed.commands.length}`]);
            trajectory.steps.push(batchPurpose);

            // Capture arrival snapshot once for the whole batch, before any write.
            if (this.deps.memory?.offerRoute) {
              const arrival = await this.captureArrival(signal);
              if (arrival) {
                trajectory.snapshotBeforeLastWrite = arrival.snapshot;
                trajectory.urlBeforeLastWrite = arrival.url;
              }
            }

            const outcomes = await this.deps.gate.requestBatchWrite(
              parsed.commands,
              parsed.purpose,
              signal,
            );

            // Count writes that reached the gate (non-refused outcomes).
            trajectory.writes += outcomes.filter((o) => o.kind === 'ran').length;
            if (outcomes.some((outcome) => outcome.kind === 'ran')) this.capabilityManager.invalidate();

            const allOk = outcomes.every(
              (o) => o.kind === 'ran' && (o.verdict == null || o.verdict.ok),
            );
            this.deps.ui.onProgressDone?.(allOk);

            // Record each outcome to the audit log.
            for (let i = 0; i < outcomes.length; i++) {
              const outcome = outcomes[i]!;
              const command = parsed.commands[i]!;
              await this.record(
                { command: command as string[], purpose: batchPurpose },
                outcome,
                instruction,
                trajectory.knowledgeUsed,
              );
            }

            // Build one combined result for the model.
            const summary = outcomes
              .map((o, idx) => {
                const cmd = parsed.commands[idx]!;
                const target = cmd[1] ?? '?';
                if (o.kind === 'refused') {
                  return `[${idx + 1}] ${target}: refused — ${o.message}`;
                }
                const verdictText = o.verdict ? renderVerdict(o.verdict) : renderResult(o.result);
                return `[${idx + 1}] ${target}: ${verdictText}`;
              })
              .join('\n\n');

            session.addToolResult(call.id, summary);

            // Warn on intent failure in the batch.
            const intentFailures = outcomes.filter(
              (o) => o.kind === 'ran' && o.verdict?.ok === false && o.verdict.failure === 'intent',
            );
            if (intentFailures.length > 0) {
              this.deps.ui.onNotice(
                `${intentFailures.length} write(s) in the batch did not land as approved.`,
                'warning',
              );
            }

            continue;
          }

          if (call.name === BROWSER_CHOOSE_TOOL_NAME) {
            const parsed = parseBrowserChooseCall(call.rawArguments);
            if (!parsed.ok) {
              session.addToolResult(call.id, parsed.message);
              continue;
            }

            const choosePurpose =
              parsed.purpose || `choose ${parsed.spec.option} from ${parsed.spec.trigger}`;
            this.deps.ui.onProgress(choosePurpose, ['choose', parsed.spec.option]);
            trajectory.steps.push(choosePurpose);

            // Arrival is captured once for the whole composite, before the
            // dropdown opens — the same reason as the batch: what a later
            // session has to recognise is where the agent stood, not the
            // half-open dialog it passed through.
            if (this.deps.memory?.offerRoute) {
              const arrival = await this.captureArrival(signal);
              if (arrival) {
                trajectory.snapshotBeforeLastWrite = arrival.snapshot;
                trajectory.urlBeforeLastWrite = arrival.url;
              }
            }

            const outcome = await this.deps.gate.requestChoose(
              parsed.spec,
              parsed.purpose,
              signal,
            );

            if (outcome.kind === 'ran') trajectory.writes++;
            if (outcome.kind === 'ran') this.capabilityManager.invalidate();

            const chooseOk =
              outcome.kind === 'ran' && (outcome.verdict == null || outcome.verdict.ok);
            this.deps.ui.onProgressDone?.(chooseOk);

            await this.record(
              { command: ['choose', parsed.spec.trigger, parsed.spec.option], purpose: choosePurpose },
              outcome,
              instruction,
              trajectory.knowledgeUsed,
            );

            // The composite's own snapshots have renumbered every ref the model
            // was holding. The gate re-witnessed the page and returned it, so
            // the result carries the refs to use next — but the model has to be
            // told that the old ones are void, or it will reuse them.
            session.addToolResult(
              call.id,
              outcome.kind === 'refused'
                ? outcome.message
                : [
                    renderResult(outcome.result),
                    outcome.verdict ? renderVerdict(outcome.verdict) : '',
                  ]
                    .filter(Boolean)
                    .join('\n\n'),
            );

            if (outcome.kind === 'ran' && outcome.verdict?.ok === false) {
              if (outcome.verdict.failure === 'intent') {
                this.deps.ui.onNotice(
                  `The page did not end up as approved: ${outcome.verdict.observed}.`,
                  'warning',
                );
              }
            }

            continue;
          }

          if (call.name !== BROWSER_TOOL_NAME) {
            session.addToolResult(
              call.id,
              `There is no tool named "${call.name}". Use "${BROWSER_TOOL_NAME}", ` +
                `"${BROWSER_BATCH_TOOL_NAME}", "${BROWSER_CHOOSE_TOOL_NAME}", ` +
                `"${BROWSER_TABLE_SCAN_TOOL_NAME}", "${BROWSER_TABLE_ENUMERATE_TOOL_NAME}", ` +
                `"${BROWSER_TABLE_FILL_TEXT_TOOL_NAME}", ` +
                `"${KNOWLEDGE_TOOL_NAME}", or "${FINISH_TOOL_NAME}".`,
            );
            continue;
          }

          const parsed = parseBrowserCall(call.rawArguments);
          if (!parsed.ok) {
            session.addToolResult(call.id, parsed.message);
            continue;
          }

          this.deps.ui.onProgress(parsed.purpose, parsed.command);
          trajectory.steps.push(parsed.purpose);

          // Remember the ref before the command runs: it is what a later
          // page-level scroll measures itself against.
          const targeted = parsed.command[1];
          if (targeted && /^@?e\d+$/.test(targeted.trim())) {
            this.lastRef = targeted.trim();
          }

          // A scroll reports success on dispatch, not on effect. Measure an
          // anchor's viewport position on both sides so a page that ignored the
          // command cannot come back as `✓ Done`. See scrollEffect.ts.
          const anchor = isScroll(parsed.command)
            ? scrollAnchor(parsed.command, this.lastRef)
            : undefined;
          const before = anchor
            ? await readAnchor(this.deps.perception, anchor, signal)
            : undefined;

          let outcome = await this.deps.channel.read(parsed.command, signal);

          let scrollEffect: ScrollEffect | undefined;
          if (anchor && outcome.kind === 'ran') {
            const after = await readAnchor(this.deps.perception, anchor, signal);
            scrollEffect = compareAnchor(before, after, anchor);
          }

          // A snapshot is where the model gets its refs, so it marks what it
          // believed each ref was. The gate re-reads the page itself rather
          // than taking this output: both sides of its later comparison have
          // to come from one snapshot form, or an untouched element compares
          // unequal to itself. See Gate.witnessPage.
          if (outcome.kind === 'ran' && isSnapshot(parsed.command)) {
            await this.deps.gate.witnessPage(signal);
          }

          // Cells in a wide table are indistinguishable from each other in the
          // snapshot — `textbox "请输入"`, twenty-one times. The column each one
          // belongs to is what tells them apart, and it is the thing the model
          // was otherwise reconstructing by counting positions.
          await withColumnLabels(parsed.command, outcome, this.deps.perception, signal);

          if (outcome.kind === 'refused' && outcome.reason === 'write_needs_approval') {
            // The page as it stands right now is where the agent arrived, and
            // that is what a later session has to recognise. Captured before the
            // write because the write may navigate away, and only when a route
            // could actually be offered — otherwise this is an extra page read
            // per write for nothing.
            if (this.deps.memory?.offerRoute) {
              const arrival = await this.captureArrival(signal);
              if (arrival) {
                trajectory.snapshotBeforeLastWrite = arrival.snapshot;
                trajectory.urlBeforeLastWrite = arrival.url;
              }
            }
            trajectory.writes++;
            outcome = await this.deps.gate.requestWrite(
              parsed.command,
              parsed.purpose,
              signal,
            );
          }

          this.capabilityManager.observe(parsed.command, outcome);

          // Signal completion so the progress line can update its glyph.
          const ok = outcome.kind === 'ran' && (outcome.verdict == null || outcome.verdict.ok);
          this.deps.ui.onProgressDone?.(ok);

          await this.record(parsed, outcome, instruction, trajectory.knowledgeUsed);

          // Both branches go back as text the model reads. A refusal explains
          // itself, so the model can pick another route instead of retrying
          // the same command against a wall. When something was judged, the
          // verdict rides along: the browser's output says what the command
          // reported, the verdict says what the page then showed, and on a
          // failure it names the class and the next step that fits it.
          session.addToolResult(
            call.id,
            outcome.kind === 'refused'
              ? outcome.message
              : [
                  renderResult(outcome.result),
                  outcome.verdict ? renderVerdict(outcome.verdict) : '',
                  scrollEffect ? renderScrollEffect(scrollEffect) : '',
                ]
                  .filter(Boolean)
                  .join('\n\n'),
          );

          // An intent failure means the page changed in a way nobody approved.
          // The model is told to stop and ask, but the user is the one who has
          // to act, so they are told directly rather than via the transcript.
          if (outcome.kind === 'ran' && outcome.verdict?.ok === false) {
            if (outcome.verdict.failure === 'intent') {
              this.deps.ui.onNotice(
                `The page did not end up as approved: ${outcome.verdict.observed}.`,
                'warning',
              );
            }
          }
        }
      }
      return this.stop(session, 'max_rounds', rounds, instruction, undefined, trajectory);
    } catch (error) {
      if (isAbortError(error)) {
        session.completePendingToolCalls(
          'This tool call was cancelled. Its effect is unknown; inspect the current page before doing anything else.',
        );
        return this.stop(session, 'aborted', rounds, instruction, undefined, trajectory);
      }
      session.completePendingToolCalls(
        'This tool call did not complete because this turn stopped unexpectedly. Inspect the current page before deciding what to do next.',
      );
      this.deps.ui.onNotice(
        `This turn stopped on an error: ${error instanceof Error ? error.message : String(error)}`,
        'error',
      );
      return this.stop(session, 'error', rounds, instruction, undefined, trajectory);
    }
  }

  /**
   * Notes that apply to the current page, or '' when there are none.
   *
   * Never breaks a turn. Memory is an accelerant, not a dependency: if recall
   * fails the task still runs, exactly as it did before there was memory.
   */
  /**
   * The page the agent had reached when it was about to write.
   *
   * A probe, not a read: the model did not ask for this look, memory took it.
   * Returns undefined on any failure — bookkeeping never interrupts a write the
   * user is waiting on.
   */
  private async captureArrival(
    signal?: AbortSignal,
  ): Promise<{ snapshot: string; url: string } | undefined> {
    try {
      // Serial, not Promise.all: the channel runs one browser command at a
      // time, and firing two at once gets one of them refused.
      const structure = await this.deps.perception.structure(signal);
      const url = await this.deps.perception.currentUrl(signal);
      if (!structure.text.trim() || !url) return undefined;
      return { snapshot: structure.text, url };
    } catch {
      return undefined;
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

  private async recall(signal?: AbortSignal): Promise<string> {
    try {
      return await this.deps.memory!.recallForCurrentPage(signal);
    } catch {
      return '';
    }
  }

  /**
   * Append one channel call to the audit log.
   *
   * Every call is recorded, reads included. A log that only holds writes cannot
   * answer "was this round all reads" — the absence of a gate step would be
   * indistinguishable from an empty file. Recording reads is what makes the
   * audit trail a snapshot that can be diffed.
   *
   * `before` / `after` are filled from the approval credential when a write was
   * gated. Reads leave them as null.
   *
   * `verification` records what the page showed afterward. This is what makes
   * the trail able to answer "did the approved change actually happen" — a
   * status of 'executed' alone only ever meant "the command was accepted".
   *
   * Logging never breaks a turn. A failed append is reported to the user and
   * the turn continues — losing the trail is bad, losing the task is worse.
   */
  private async record(
    parsed: { command: string[]; purpose: string },
    outcome: Awaited<ReturnType<Channel['read']>>,
    instruction: string,
    knowledgeUsed: readonly string[] = [],
  ): Promise<void> {
    try {
      const isWrite = outcome.kind === 'ran' && outcome.verbClass === 'write';
      const audit = outcome.kind === 'ran' ? outcome.audit : undefined;
      const verdict = outcome.kind === 'ran' ? outcome.verdict : undefined;

      await this.deps.log.append({
        recordType: 'write_operation',
        timestamp: new Date().toISOString(),
        rawInstruction: instruction,
        toolCall: { name: BROWSER_TOOL_NAME, args: parsed.command },
        before: audit?.before ?? null,
        after: audit?.after ?? null,
        // What the model had in hand when it chose this. Without it, "the
        // document was wrong" and "the model was wrong" leave identical traces.
        ...(knowledgeUsed.length > 0 ? { knowledgeUsed: [...knowledgeUsed] } : {}),
        // A refused command never reached the browser, so it is not a failure
        // of the task — it is the channel declining. 'cancelled' says that
        // without claiming anything was attempted.
        //
        // A write the page contradicts is recorded as 'failed', not 'executed'.
        // Writing 'executed' for a value that never changed would put the one
        // claim the trail exists to support — that approved changes happened —
        // beyond checking.
        status:
          outcome.kind === 'refused'
            ? 'cancelled'
            : verdict?.ok === false
              ? 'failed'
              : 'executed',
        ...(outcome.kind === 'refused'
          ? { error: outcome.message }
          : {
              risk: isWrite ? this.deps.gate.classifyRisk(parsed.command) : ('low' as const),
              // Read off the credential the gate issued, never re-derived here.
              // The gate is the only thing that knows what it asked and what the
              // user answered; a second classification at this call site could
              // disagree with the first, and the log would record the wrong one.
              ...(audit
                ? {
                    decision:
                      audit.approvalMode === 'auto'
                        ? ('auto_approve' as const)
                        : audit.sensitivity === 'sensitive'
                          ? ('double_confirm' as const)
                          : ('confirm' as const),
                    approval: {
                      mode: audit.approvalMode,
                      permissionLevel: audit.permissionLevel,
                      sensitivity: audit.sensitivity,
                      // Which binding the credential carried: with a column, or
                      // role and name alone. Recorded only when a column was
                      // actually bound, so the log does not grow a `false` on
                      // every write on every page that has no table.
                      ...(audit.columnVerified ? { columnVerified: true } : {}),
                      ...(audit.sensitivityReason
                        ? { sensitivityReason: audit.sensitivityReason }
                        : {}),
                    },
                  }
                : { decision: 'auto_approve' as const }),
              ...(verdict
                ? {
                    verification: {
                      checked: true,
                      ok: verdict.ok,
                      observed: verdict.observed,
                      ...(verdict.ok ? {} : { failure: verdict.failure }),
                    },
                  }
                : isWrite
                  ? { verification: { checked: false } }
                  : {}),
            }),
      });
    } catch {
      this.deps.ui.onNotice('This step could not be written to the audit log.', 'info');
    }
  }

  /** Persist this turn's new messages, then report. Append-only. */
  private async stop(
    session: Session,
    stopReason: StopReason,
    rounds: number,
    instruction: string,
    summary?: string,
    trajectory?: Trajectory,
  ): Promise<TurnResult> {
    // Mark memory outcomes before persisting the session
    if (this.deps.memory?.markMemoryOutcomes && trajectory) {
      const success = stopReason === 'done';
      const memoryIds = this.collectRecalledMemoryIds(trajectory);
      if (memoryIds.length > 0) {
        try {
          await this.deps.memory.markMemoryOutcomes(memoryIds, success);
        } catch {
          // Failing to mark outcomes is our problem, not the user's
        }
      }
    }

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

  /**
   * Collect all memory IDs that were recalled this turn.
   *
   * Delegates to the memory service, which tracks what it injected. Falls back
   * to an empty list when the service does not implement tracking (older
   * implementations or test doubles).
   */
  private collectRecalledMemoryIds(_trajectory: Trajectory): string[] {
    if (!this.deps.memory?.getRecalledMemoryIds) {
      return [];
    }
    return this.deps.memory.getRecalledMemoryIds();
  }
}

/**
 * Verbatim browser output, with the exit code only when it is non-zero.
 *
 * Empty stdout is reported as such rather than as an empty string: "the command
 * produced no output" is a fact, and a blank tool result reads like a bug.
 */
/**
 * Is this the command that hands the model a fresh set of refs?
 *
 * Only `snapshot` renumbers what `@eN` means. `get text` and the rest return
 * content against refs that already exist, so treating them as a new sighting
 * would record a ref map the model never saw.
 */
function isSnapshot(command: readonly string[]): boolean {
  return command[0] === 'snapshot';
}

/**
 * Label a snapshot's table cells with the column each one sits in.
 *
 * Only for snapshots, and only ever additive: on any failure the snapshot goes
 * back untouched. A model reading an unlabelled snapshot is where we started;
 * a model reading a wrongly labelled one is worse off than that.
 */
async function withColumnLabels(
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

function renderResult(result: {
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

type ParsedBrowserCall =
  | { ok: true; command: string[]; purpose: string }
  | { ok: false; message: string };

function parseBrowserCall(raw: string): ParsedBrowserCall {
  let args: unknown;
  try {
    args = JSON.parse(raw || '{}');
  } catch {
    return { ok: false, message: 'Those arguments were not valid JSON. Send them again.' };
  }
  const command = (args as { command?: unknown }).command;
  if (
    !Array.isArray(command) ||
    command.length === 0 ||
    !command.every((part): part is string => typeof part === 'string')
  ) {
    return {
      ok: false,
      message:
        '"command" must be a non-empty array of strings, e.g. ["snapshot","-i"].',
    };
  }
  const purpose = (args as { purpose?: unknown }).purpose;
  return {
    ok: true,
    command,
    purpose: typeof purpose === 'string' && purpose.trim() ? purpose.trim() : command.join(' '),
  };
}

/** The document name from a `knowledge` call, or '' when it is unusable. */
function parseKnowledgeCall(raw: string): string {
  try {
    const args = JSON.parse(raw || '{}') as { name?: unknown };
    return typeof args.name === 'string' && args.name.trim() ? args.name.trim() : '';
  } catch {
    return '';
  }
}

/** `browser_table_scan` is intentionally argument-free: table identity comes from the live page. */
function parseEmptyToolCall(raw: string): boolean {
  try {
    const args = JSON.parse(raw || '{}');
    return !!args && typeof args === 'object' && !Array.isArray(args) && Object.keys(args).length === 0;
  } catch {
    return false;
  }
}

type ParsedTableFillTextCall =
  | {
      ok: true;
      spec: {
        values?: { retail?: string; declared?: string; stock?: string; weight?: string; package?: string[] };
        cells: Array<{ rowKey: string; columnKey: string; slot: number; value: string }>;
        skipColumns: string[];
      };
      purpose?: string;
    }
  | { ok: false; message: string };

function parseTableFillTextCall(raw: string): ParsedTableFillTextCall {
  let args: unknown;
  try {
    args = JSON.parse(raw || '{}');
  } catch {
    return { ok: false, message: 'Those arguments were not valid JSON. Send them again.' };
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, message: 'Table fill arguments must be an object.' };
  }
  const values = (args as { values?: unknown }).values;
  if (values !== undefined && (!values || typeof values !== 'object' || Array.isArray(values))) {
    return { ok: false, message: '"values" must be an object of uniform base-column values.' };
  }
  const record = (values ?? {}) as Record<string, unknown>;
  const allowed = new Set(['retail', 'declared', 'stock', 'weight', 'package']);
  const unknown = Object.keys(record).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    return { ok: false, message: `Unsupported text-table value columns: ${unknown.join(', ')}.` };
  }
  const out: { retail?: string; declared?: string; stock?: string; weight?: string; package?: string[] } = {};
  for (const key of ['retail', 'declared', 'stock', 'weight'] as const) {
    if (record[key] === undefined) continue;
    if (typeof record[key] !== 'string') {
      return { ok: false, message: `values.${key} must be a string.` };
    }
    out[key] = record[key];
  }
  if (record.package !== undefined) {
    if (!Array.isArray(record.package) || record.package.length === 0 || record.package.length > 3 ||
      !record.package.every((value): value is string => typeof value === 'string')) {
      return { ok: false, message: 'values.package must be an array of one to three strings.' };
    }
    out.package = record.package;
  }
  const rawCells = (args as { cells?: unknown }).cells;
  if (rawCells !== undefined && !Array.isArray(rawCells)) {
    return { ok: false, message: 'cells must be an array of exact semantic table-cell bindings.' };
  }
  const cells: Array<{ rowKey: string; columnKey: string; slot: number; value: string }> = [];
  const seenCells = new Set<string>();
  for (const [index, rawCell] of (rawCells ?? []).entries()) {
    if (!rawCell || typeof rawCell !== 'object' || Array.isArray(rawCell)) {
      return { ok: false, message: `cells[${index}] must be an object.` };
    }
    const cell = rawCell as Record<string, unknown>;
    const extra = Object.keys(cell).filter((key) => !['rowKey', 'columnKey', 'slot', 'value'].includes(key));
    if (extra.length > 0) return { ok: false, message: `Unsupported keys in cells[${index}]: ${extra.join(', ')}.` };
    if (typeof cell.rowKey !== 'string' || !cell.rowKey.trim()) {
      return { ok: false, message: `cells[${index}].rowKey must be a non-empty string from browser_table_scan.` };
    }
    if (typeof cell.columnKey !== 'string' || !cell.columnKey.trim()) {
      return { ok: false, message: `cells[${index}].columnKey must be a non-empty string from browser_table_scan.` };
    }
    const slot = cell.slot === undefined ? 0 : cell.slot;
    if (!Number.isInteger(slot) || (slot as number) < 0) {
      return { ok: false, message: `cells[${index}].slot must be a non-negative integer.` };
    }
    if (typeof cell.value !== 'string') {
      return { ok: false, message: `cells[${index}].value must be a string.` };
    }
    const id = `${cell.rowKey}\u0001${cell.columnKey}\u0001${slot}`;
    if (seenCells.has(id)) {
      return { ok: false, message: `Duplicate exact table cell in cells[${index}]: ${cell.rowKey} / ${cell.columnKey}[${(slot as number) + 1}].` };
    }
    seenCells.add(id);
    cells.push({ rowKey: cell.rowKey, columnKey: cell.columnKey, slot: slot as number, value: cell.value });
  }
  const rawMatrix = (args as { matrix?: unknown }).matrix;
  if (rawMatrix !== undefined) {
    if (!rawMatrix || typeof rawMatrix !== 'object' || Array.isArray(rawMatrix)) {
      return { ok: false, message: 'matrix must contain columnKeys and rows.' };
    }
    const matrix = rawMatrix as Record<string, unknown>;
    const matrixExtra = Object.keys(matrix).filter((key) => !['columnKeys', 'rows'].includes(key));
    if (matrixExtra.length > 0) return { ok: false, message: `Unsupported matrix keys: ${matrixExtra.join(', ')}.` };
    if (!Array.isArray(matrix.columnKeys) || matrix.columnKeys.length === 0 ||
      !matrix.columnKeys.every((value): value is string => typeof value === 'string' && !!value.trim())) {
      return { ok: false, message: 'matrix.columnKeys must be a non-empty array of scanned column keys.' };
    }
    if (new Set(matrix.columnKeys).size !== matrix.columnKeys.length) {
      return { ok: false, message: 'matrix.columnKeys must not contain duplicates.' };
    }
    if (!Array.isArray(matrix.rows) || matrix.rows.length === 0) {
      return { ok: false, message: 'matrix.rows must be a non-empty array.' };
    }
    for (const [rowIndex, rawRow] of matrix.rows.entries()) {
      if (!rawRow || typeof rawRow !== 'object' || Array.isArray(rawRow)) {
        return { ok: false, message: `matrix.rows[${rowIndex}] must be an object.` };
      }
      const row = rawRow as Record<string, unknown>;
      const rowExtra = Object.keys(row).filter((key) => !['rowKey', 'values'].includes(key));
      if (rowExtra.length > 0) return { ok: false, message: `Unsupported keys in matrix.rows[${rowIndex}]: ${rowExtra.join(', ')}.` };
      if (typeof row.rowKey !== 'string' || !row.rowKey.trim()) {
        return { ok: false, message: `matrix.rows[${rowIndex}].rowKey must be a non-empty key from the table reader.` };
      }
      if (!Array.isArray(row.values) || row.values.length !== matrix.columnKeys.length ||
        !row.values.every((value): value is string => typeof value === 'string')) {
        return { ok: false, message: `matrix.rows[${rowIndex}].values must contain exactly ${matrix.columnKeys.length} strings.` };
      }
      for (let columnIndex = 0; columnIndex < matrix.columnKeys.length; columnIndex++) {
        const columnKey = matrix.columnKeys[columnIndex]!;
        const id = `${row.rowKey}\u0001${columnKey}\u00010`;
        if (seenCells.has(id)) {
          return { ok: false, message: `Duplicate exact table cell in matrix.rows[${rowIndex}]: ${row.rowKey} / ${columnKey}[1].` };
        }
        seenCells.add(id);
        cells.push({ rowKey: row.rowKey, columnKey, slot: 0, value: row.values[columnIndex]! });
      }
    }
  }
  if (Object.keys(out).length === 0 && cells.length === 0) {
    return { ok: false, message: 'Provide at least one uniform base value, exact cell, or exact matrix.' };
  }
  const skip = (args as { skipColumns?: unknown }).skipColumns;
  if (skip !== undefined && (!Array.isArray(skip) || !skip.every((value): value is string => typeof value === 'string'))) {
    return { ok: false, message: 'skipColumns must be an array of strings.' };
  }
  const purpose = (args as { purpose?: unknown }).purpose;
  return {
    ok: true,
    spec: { ...(Object.keys(out).length > 0 ? { values: out } : {}), cells, skipColumns: skip ?? [] },
    ...(typeof purpose === 'string' && purpose.trim() ? { purpose: purpose.trim() } : {}),
  };
}

function parseFinish(raw: string): { outcome: 'done' | 'blocked'; summary: string } {
  try {
    const args = JSON.parse(raw || '{}') as { outcome?: unknown; summary?: unknown };
    return {
      outcome: args.outcome === 'blocked' ? 'blocked' : 'done',
      summary:
        typeof args.summary === 'string' && args.summary.trim()
          ? args.summary.trim()
          : 'The turn finished without a summary.',
    };
  } catch {
    return { outcome: 'done', summary: 'The turn finished without a summary.' };
  }
}

type ParsedBrowserBatchCall =
  | { ok: true; commands: ReadonlyArray<readonly string[]>; purpose?: string }
  | { ok: false; message: string };

function parseBrowserBatchCall(raw: string): ParsedBrowserBatchCall {
  let args: unknown;
  try {
    args = JSON.parse(raw || '{}');
  } catch {
    return { ok: false, message: 'Those arguments were not valid JSON. Send them again.' };
  }

  const commands = (args as { commands?: unknown }).commands;
  if (!Array.isArray(commands) || commands.length < 2) {
    return {
      ok: false,
      message: '"commands" must be an array of at least 2 commands.',
    };
  }

  for (let i = 0; i < commands.length; i++) {
    const cmd = commands[i];
    if (
      !Array.isArray(cmd) ||
      cmd.length === 0 ||
      !cmd.every((part): part is string => typeof part === 'string')
    ) {
      return {
        ok: false,
        message: `Command at index ${i} is not a valid array of strings.`,
      };
    }
  }

  const purpose = (args as { purpose?: unknown }).purpose;
  return {
    ok: true,
    commands: commands as ReadonlyArray<readonly string[]>,
    ...(typeof purpose === 'string' && purpose.trim() ? { purpose: purpose.trim() } : {}),
  };
}

type ParsedBrowserChooseCall =
  | { ok: true; spec: ChooseSpec; purpose?: string }
  | { ok: false; message: string };

function parseBrowserChooseCall(raw: string): ParsedBrowserChooseCall {
  let args: unknown;
  try {
    args = JSON.parse(raw || '{}');
  } catch {
    return { ok: false, message: 'Those arguments were not valid JSON. Send them again.' };
  }

  const trigger = (args as { trigger?: unknown }).trigger;
  if (typeof trigger !== 'string' || !trigger.trim()) {
    return {
      ok: false,
      message: '"trigger" must be the dropdown\'s ref from a snapshot, e.g. "@e56".',
    };
  }

  const option = (args as { option?: unknown }).option;
  if (typeof option !== 'string' || !option.trim()) {
    return {
      ok: false,
      message: '"option" must be the visible text of the option to choose, e.g. "普货".',
    };
  }

  const confirm = (args as { confirm?: unknown }).confirm;
  const spec: ChooseSpec = {
    trigger: trigger.trim(),
    option: option.trim(),
    ...(typeof confirm === 'string' && confirm.trim() ? { confirm: confirm.trim() } : {}),
  };

  const purpose = (args as { purpose?: unknown }).purpose;
  return {
    ok: true,
    spec,
    ...(typeof purpose === 'string' && purpose.trim() ? { purpose: purpose.trim() } : {}),
  };
}

export type { ChatCompletionMessageParam };
