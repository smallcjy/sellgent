import type { LlmClient } from '../llm/client.js';
import type { Perception } from '../perception/perception.js';
import type { FinishedRun, MemoryPort } from '../kernel/loop.js';
import type { MemoryStore } from './memoryStore.js';
import type { TemplateStore } from './templateStore.js';
import { distillCorrection } from './distill.js';
import { distillRoute } from './distillRoute.js';
import { distillTemplate } from './distillTemplate.js';
import { bestRoute } from './goalMatch.js';
import { checkLandmarks, pickLandmarks } from './landmark.js';
import { renderMemories, renderRoute, renderTemplate } from './inject.js';

export interface MemoryServiceDeps {
  store: MemoryStore;
  templateStore?: TemplateStore;
  perception: Perception;
  /** Used only to distill a correction into a durable lesson. */
  llm: LlmClient;
  /**
   * Chrome profile name, standing in for the account. Undefined means no
   * account could be identified, in which case only site knowledge is recalled
   * — better to lose the strategy notes than to apply one account's to another.
   */
  account?: string;
  /** Reports a memory being learned or a failure to learn one. */
  onNotice?: (message: string) => void;
  /**
   * Why something was skipped. For fixtures and diagnosis, not for the user:
   * a route silently not offered is correct behaviour, but an undiagnosable
   * skip is a bug wearing that behaviour's clothes.
   */
  onDebug?: (message: string) => void;
  /**
   * Asks the user a short question. Required for route memory: a route is only
   * kept when they say so. Absent means routes are never offered — the run is
   * not stored silently.
   */
  ask?: (prompt: string) => Promise<string>;
  /** Clears transient output before the question is drawn, as the gate does. */
  onBeforeAsk?: () => void;
}

/**
 * Binds the store, the distiller, and the page to the narrow port the kernel
 * uses. This is the only place that knows all three.
 *
 * Distillation is deliberately fire-and-forget. It costs an LLM call, and
 * making the user wait for it at the moment they corrected the agent would
 * charge them for a bookkeeping step they did not ask for — they are mid-task,
 * and the correction has already been passed to the model as an instruction.
 */
export class MemoryService implements MemoryPort {
  /** In-flight distillations, so shutdown can wait for them. */
  private pending: Promise<unknown>[] = [];
  /**
   * The url whose landmark check most recently failed.
   *
   * The check is retried as the agent navigates, because landmarks sit at the
   * destination and "not there yet" is the normal early answer. But retrying on
   * a page that already said no costs one snapshot per round for an answer that
   * cannot have changed.
   */
  private lastRejectedAt: string | undefined;
  /** IDs of memories recalled in the current turn. */
  private lastRecalledIds: string[] = [];
  /** ID of the route recalled in the current turn. */
  private lastRecalledRouteId: string | undefined;
  /** Name of the template invoked in the current turn. */
  private lastInvokedTemplate: string | undefined;

  constructor(private readonly deps: MemoryServiceDeps) {}

  async recallForCurrentPage(signal?: AbortSignal): Promise<string> {
    const url = await this.deps.perception.currentUrl(signal);
    const origin = originOf(url);
    if (!origin) return '';

    const entries = await this.deps.store.recall(origin, this.deps.account);
    const rendered = renderMemories(entries);

    // Track which memories were recalled so we can mark their outcome later
    this.lastRecalledIds = rendered.ids;

    return rendered.text;
  }

  /**
   * The route for this request, if one is stored and the page still matches it.
   *
   * Three gates, all decided by code. The model is never asked whether its own
   * memory still holds; STALE (2605.06527) measures that at 55.2%, and 45% wrong
   * on a real account is not a rate worth having.
   *
   *   1. a stored route whose goal the request covers   (`bestRoute`)
   *   2. same origin as where the landmarks were taken
   *   3. every landmark resolves on the live page       (`checkLandmarks`)
   *
   * Returns '' at every failure, and silently: a dropped hint leaves the agent
   * exploring exactly as it did before there was route memory, which is the
   * behaviour to fall back to. Telling the user their route did not apply turns
   * our bookkeeping into their problem.
   *
   * Called every round rather than once, because gate 3 is a question about
   * *now*. Landmarks are recorded at the destination, so on the round that opens
   * the site they legitimately do not resolve yet — that is "not there yet", not
   * "expired", and the two are indistinguishable from a single look.
   */
  async recallRoute(request: string, signal?: AbortSignal): Promise<string> {
    if (!this.deps.account) return '';

    const url = await this.deps.perception.currentUrl(signal);
    const origin = originOf(url);
    if (!origin) return '';

    const candidates = await this.deps.store.routes(origin, this.deps.account);
    if (candidates.length === 0) return '';

    const match = bestRoute(request, candidates);
    if (!match) return '';

    const route = match.entry.route!;
    // Gate 2 before gate 3: comparing two strings is free, and a different
    // origin is rejected without paying for a snapshot.
    if (originOf(route.capturedAt) !== origin) {
      this.deps.onDebug?.(`route "${route.goal}" skipped: captured on another origin`);
      return '';
    }

    // Re-checking the same url every round costs a snapshot and can only give
    // the same answer. Retrying is still right — the page changes under us as
    // the agent navigates — but only once per page.
    if (this.lastRejectedAt === url) return '';

    const structure = await this.deps.perception.structure(signal);
    if (!checkLandmarks(structure.text, route.landmarks)) {
      this.lastRejectedAt = url;
      this.deps.onDebug?.(`route "${route.goal}" not applied: landmarks do not resolve here`);
      return '';
    }

    this.deps.onDebug?.(`route "${route.goal}" applied (score ${match.score.toFixed(2)})`);
    const rendered = renderRoute(match.entry);

    // Track which route was recalled
    this.lastRecalledRouteId = rendered.id;

    return rendered.text;
  }

  observeCorrection(correction: string, proposed: string): void {
    const task = this.learn(correction, proposed).catch(() => {
      // Failing to learn is never allowed to surface as a task failure. The
      // user corrected the agent and the agent acted on it; whether we also
      // filed it away is our problem, not theirs.
    });
    this.pending.push(task);
  }

  /**
   * Offer a finished run as a route.
   *
   * Asked, never assumed. Stage 1 filed corrections away silently, which sits
   * badly with a product whose claim is that you can hand it a real account —
   * and a route is a bigger thing to have taken without being asked, because it
   * is what shortens the agent's search next time.
   *
   * Order matters: ask first, distill second. Inducing the route costs an LLM
   * call, and spending it before knowing whether the user wants it charges them
   * for a decision they have not made.
   */
  async offerRoute(run: FinishedRun, signal?: AbortSignal): Promise<void> {
    const ask = this.deps.ask;
    if (!ask) return;

    // No landmarks means no expiry check, and a route hint without one is the
    // thing this design exists to prevent. Skipping is right, but a skip nobody
    // can explain is a bug that looks like a decision — so each reason says
    // itself. `onDebug` is separate from `onNotice`: the user does not need to
    // hear why a question they were never asked went unasked.
    if (!run.snapshotBeforeLastWrite || !run.urlBeforeLastWrite) {
      this.deps.onDebug?.('route not offered: no page was captured before the write');
      return;
    }

    const origin = originOf(run.urlBeforeLastWrite);
    if (!origin) {
      this.deps.onDebug?.(`route not offered: unparseable url ${run.urlBeforeLastWrite}`);
      return;
    }
    if (!this.deps.account) {
      this.deps.onDebug?.('route not offered: no account to scope it to');
      return;
    }

    // Picked before asking: if nothing survives the selectivity and
    // session-state filters there is no route to offer, and the user should not
    // be asked a question whose yes we could not honour.
    const landmarks = pickLandmarks(run.snapshotBeforeLastWrite, [], 3);
    if (landmarks.length < 2) {
      this.deps.onDebug?.(
        `route not offered: only ${landmarks.length} usable landmark(s) on the page`,
      );
      return;
    }

    this.deps.onBeforeAsk?.();
    const answer = await ask('Remember how to do this next time? [y/N] ');
    if (answer.trim().toLowerCase() !== 'y') return;

    const induced = await distillRoute(
      { instruction: run.instruction, summary: run.summary, steps: run.steps },
      this.deps.llm,
      signal,
    );
    if (!induced.keep) {
      this.deps.onNotice?.(`Not stored as a route: ${induced.reason}`);
      return;
    }

    await this.deps.store.remember({
      kind: 'route',
      origin,
      account: this.deps.account,
      text: induced.path,
      trigger: run.instruction,
      route: {
        goal: induced.goal,
        path: induced.path,
        landmarks,
        capturedAt: run.urlBeforeLastWrite,
      },
    });
    this.deps.onNotice?.(`Route remembered: ${induced.goal}`);
  }

  /**
   * Recall a task template by name and render it with user data.
   *
   * Templates are explicitly invoked (`/templateName <data>`), not fuzzy-matched
   * by goal. By the time this is called, the user has chosen to run this template.
   */
  async recallTemplate(
    templateName: string,
    data: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<string> {
    if (!this.deps.templateStore || !this.deps.account) return '';

    const template = await this.deps.templateStore.read(this.deps.account, templateName);
    if (!template) {
      this.deps.onDebug?.(`template "${templateName}" not found`);
      return '';
    }

    // Track which template was invoked
    this.lastInvokedTemplate = templateName;

    this.deps.onDebug?.(`template "${templateName}" loaded`);
    return renderTemplate(template, data);
  }

  /**
   * Offer a finished run as a task template.
   *
   * Similar to offerRoute, but produces a richer artifact: route + field
   * mappings + known pitfalls. The user can edit the generated markdown and
   * invoke it by name in future sessions.
   *
   * Order: ask first, distill second (same as offerRoute).
   */
  async offerTemplate(run: FinishedRun, signal?: AbortSignal): Promise<void> {
    const ask = this.deps.ask;
    if (!ask || !this.deps.templateStore || !this.deps.account) return;

    // Same prerequisites as route: need a page snapshot before the write
    if (!run.snapshotBeforeLastWrite || !run.urlBeforeLastWrite) {
      this.deps.onDebug?.('template not offered: no page was captured before the write');
      return;
    }

    const origin = originOf(run.urlBeforeLastWrite);
    if (!origin) {
      this.deps.onDebug?.(`template not offered: unparseable url ${run.urlBeforeLastWrite}`);
      return;
    }

    this.deps.onBeforeAsk?.();
    const answer = await ask('Save this as a reusable template? [y/N] ');
    if (answer.trim().toLowerCase() !== 'y') return;

    const induced = await distillTemplate(
      {
        instruction: run.instruction,
        summary: run.summary,
        steps: run.steps,
        account: this.deps.account,
        origin,
        // TODO: pass corrections if we track them in FinishedRun
      },
      this.deps.llm,
      signal,
    );

    if (!induced.keep) {
      this.deps.onNotice?.(`Not stored as a template: ${induced.reason}`);
      return;
    }

    // Write the template markdown file
    await this.deps.templateStore.write(
      this.deps.account,
      induced.suggestedName,
      induced.markdown,
    );

    this.deps.onNotice?.(
      `Template saved: ${induced.suggestedName} (edit it in memory/templates/${this.deps.account}/)`,
    );
  }

  /** Wait for in-flight distillations. Called at shutdown so nothing is lost. */
  async drain(): Promise<void> {
    const inFlight = this.pending;
    this.pending = [];
    await Promise.allSettled(inFlight);
  }

  /**
   * Mark the outcome of memories that were recalled this turn.
   *
   * Called by the loop when a turn ends, with whether it succeeded or failed.
   * Increments success or failure counts for the memories that were injected,
   * so low-success memories can be filtered out of future recalls.
   */
  async markMemoryOutcomes(memoryIds: string[], success: boolean): Promise<void> {
    for (const id of memoryIds) {
      await this.deps.store.markOutcome(id, success);
    }

    // Clear tracked state for the next turn
    this.lastRecalledIds = [];
    this.lastRecalledRouteId = undefined;
    this.lastInvokedTemplate = undefined;
  }

  /**
   * Collect all memory IDs that were recalled this turn.
   *
   * Called by the loop to gather what should be marked when the turn ends.
   * Includes corrections/strategies, the route if one was applied, and the
   * template if one was invoked.
   */
  getRecalledMemoryIds(): string[] {
    const ids = [...this.lastRecalledIds];
    if (this.lastRecalledRouteId) {
      ids.push(this.lastRecalledRouteId);
    }
    // Templates are stored separately (not in MemoryStore), so they're not
    // marked via this path. If template success/failure tracking is needed,
    // it will go through TemplateStore.
    return ids;
  }

  private async learn(correction: string, proposed: string): Promise<void> {
    const url = await this.deps.perception.currentUrl();
    const origin = originOf(url);
    if (!origin) return;

    const result = await distillCorrection(
      {
        correction,
        trigger: proposed,
        origin,
        ...(this.deps.account ? { account: this.deps.account } : {}),
      },
      this.deps.llm,
    );

    if (!result.keep) return;

    await this.deps.store.remember(result.entry);
    this.deps.onNotice?.(`Noted for next time: ${result.entry.text}`);
  }
}

/**
 * Origin of a URL, or '' when it has none.
 *
 * The origin is the scope key, so a URL we cannot parse means we cannot decide
 * what a memory would apply to — and a memory filed under the wrong scope is
 * worse than one never filed.
 */
export function originOf(url: string): string {
  if (!url || url === '(unknown)') return '';
  try {
    const origin = new URL(url).origin;
    // Opaque origins serialise to the literal "null" — file://, data:, and
    // sandboxed frames all land there. Treating that as a scope key would file
    // every local file under one shared scope, so it counts as no origin.
    return origin === 'null' ? '' : origin;
  } catch {
    return '';
  }
}
