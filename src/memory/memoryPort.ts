import type { LlmClient } from '../llm/client.js';
import type { Perception } from '../perception/perception.js';
import type { FinishedRun, MemoryPort } from '../kernel/loop.js';
import type { MemoryStore } from './memoryStore.js';
import { distillCorrection } from './distill.js';
import { distillRoute } from './distillRoute.js';
import { pickLandmarks } from './landmark.js';
import { renderMemories } from './inject.js';

export interface MemoryServiceDeps {
  store: MemoryStore;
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

  constructor(private readonly deps: MemoryServiceDeps) {}

  async recallForCurrentPage(signal?: AbortSignal): Promise<string> {
    const url = await this.deps.perception.currentUrl(signal);
    const origin = originOf(url);
    if (!origin) return '';

    const entries = await this.deps.store.recall(origin, this.deps.account);
    return renderMemories(entries);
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

  /** Wait for in-flight distillations. Called at shutdown so nothing is lost. */
  async drain(): Promise<void> {
    const inFlight = this.pending;
    this.pending = [];
    await Promise.allSettled(inFlight);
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
