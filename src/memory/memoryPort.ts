import type { LlmClient } from '../llm/client.js';
import type { Perception } from '../perception/perception.js';
import type { MemoryPort } from '../kernel/loop.js';
import type { MemoryStore } from './memoryStore.js';
import { distillCorrection } from './distill.js';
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
    return new URL(url).origin;
  } catch {
    return '';
  }
}
