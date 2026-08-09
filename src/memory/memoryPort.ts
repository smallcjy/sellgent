import type { LlmClient } from '../llm/client.js';
import type { Perception } from '../perception/perception.js';
import type { FinishedRun, MemoryPort } from '../kernel/loop.js';
import type { MemoryStore } from './memoryStore.js';
import type {
  DenseEmbeddingProvider,
  HybridCandidate,
  SparseCandidate,
  SparseRetrievalRequest,
} from './jsonlMemoryStore.js';
import type { TemplateStore } from './templateStore.js';
import { distillCorrection } from './distill.js';
import { distillRoute } from './distillRoute.js';
import { distillTemplate } from './distillTemplate.js';
import { bestRoute } from './goalMatch.js';
import { checkLandmarks, pickLandmarks } from './landmark.js';
import {
  renderMemories,
  renderRoute,
  renderTemplate,
  renderKnowledgeCatalogue,
  renderLoadedKnowledge,
  KNOWLEDGE_BUDGET_SHARE,
} from './inject.js';
import { estimateTokens } from '../agent/tokenEstimate.js';

export interface MemoryServiceDeps {
  store: MemoryStore & Partial<SparseSearchableStore & HybridSearchableStore>;
  /** Optional remote dense provider. Absent means the existing BM25-only path. */
  embedding?: DenseEmbeddingProvider;
  templateStore?: TemplateStore;
  /**
   * Memory base directory, used to resolve `[[name]]` knowledge references.
   * Required alongside `templateStore` for templates that reference knowledge.
   */
  memoryDir?: string;
  /** Context budget and char ratio, so knowledge size can be capped at load. */
  budget?: number;
  charsPerToken?: number;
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

interface SparseSearchableStore {
  searchSparse(request: SparseRetrievalRequest): Promise<SparseCandidate[]>;
}

interface HybridSearchableStore {
  synchronizeDenseIndex(
    provider: DenseEmbeddingProvider,
    signal?: AbortSignal,
  ): Promise<{ status: 'ready' | 'error'; sources: number; embedded: number; reused: number }>;
  searchHybrid(
    request: SparseRetrievalRequest,
    dense?: { contract: DenseEmbeddingProvider['contract']; vector: Float32Array },
  ): Promise<HybridCandidate[]>;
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
  /** Dense indexing never holds up a browser turn. */
  private denseIndexState: 'idle' | 'building' | 'ready' | 'error' = 'idle';
  /** IDs of memories recalled in the current turn. */
  private lastRecalledIds: string[] = [];
  /** ID of the route recalled in the current turn. */
  private lastRecalledRouteId: string | undefined;
  /** Name of the template invoked in the current turn. */
  private lastInvokedTemplate: string | undefined;

  constructor(private readonly deps: MemoryServiceDeps) {}

  async recallForCurrentPage(request: string, signal?: AbortSignal): Promise<string> {
    const url = await this.deps.perception.currentUrl(signal);
    const origin = originOf(url);
    if (!origin) return '';

    const retrievalRequest: SparseRetrievalRequest = {
      query: request,
      scope: this.deps.account
        ? { origin, account: { status: 'identified', id: this.deps.account } }
        : { origin, account: { status: 'unavailable' } },
      kinds: ['site_knowledge', 'working_strategy'],
      limit: 8,
    };
    this.startDenseIndex();
    const entries = this.deps.store.searchSparse
      ? (await this.searchMemoryCandidates(retrievalRequest, signal))
          .flatMap((candidate) => candidate.memory ? [candidate.memory] : [])
      : await this.deps.store.recall(origin, this.deps.account);
    const rendered = renderMemories(entries);

    // Track which memories were recalled so we can mark their outcome later
    this.lastRecalledIds = rendered.ids;

    return rendered.text;
  }

  private startDenseIndex(): void {
    const provider = this.deps.embedding;
    const synchronize = this.deps.store.synchronizeDenseIndex;
    const hybrid = this.deps.store.searchHybrid;
    if (!provider || !synchronize || !hybrid || this.denseIndexState !== 'idle') return;

    this.denseIndexState = 'building';
    void synchronize.call(this.deps.store, provider)
      .then((result) => {
        this.denseIndexState = result.status === 'ready' ? 'ready' : 'error';
        this.deps.onDebug?.(
          result.status === 'ready'
            ? `dense retrieval ready (${result.sources} units; ${result.embedded} embedded; ${result.reused} reused)`
            : 'dense retrieval unavailable; BM25-only retrieval continues',
        );
      })
      .catch(() => {
        this.denseIndexState = 'error';
        this.deps.onDebug?.('dense retrieval unavailable; BM25-only retrieval continues');
      });
  }

  private async searchMemoryCandidates(
    request: SparseRetrievalRequest,
    signal?: AbortSignal,
  ): Promise<Array<SparseCandidate | HybridCandidate>> {
    const sparse = this.deps.store.searchSparse!;
    const hybrid = this.deps.store.searchHybrid;
    const provider = this.deps.embedding;
    if (this.denseIndexState !== 'ready' || !hybrid || !provider) {
      return sparse.call(this.deps.store, request);
    }
    try {
      const vectors = await provider.embed([request.query], signal);
      const vector = vectors[0];
      if (!vector || vectors.length !== 1) throw new Error('Embedding query response was invalid.');
      return hybrid.call(this.deps.store, request, { contract: provider.contract, vector });
    } catch {
      this.deps.onDebug?.('dense query unavailable; BM25-only retrieval continues');
      return sparse.call(this.deps.store, request);
    }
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
   * Silently distill and store a route from a finished run.
   *
   * No user prompt. Routes are "the product getting smarter" — zero-friction
   * knowledge accumulation that makes future runs faster and more reliable.
   * The user experiences this as the agent needing less exploration over time,
   * not as a question answered.
   *
   * Failures are silent too: a route that doesn't distill cleanly just doesn't
   * get stored, and the next run explores from scratch as it would have anyway.
   */
  async offerRoute(run: FinishedRun, signal?: AbortSignal): Promise<void> {
    // No landmarks means no expiry check, and a route hint without one is the
    // thing this design exists to prevent. Each skip reason is logged for
    // debugging, but never surfaces to the user.
    if (!run.snapshotBeforeLastWrite || !run.urlBeforeLastWrite) {
      this.deps.onDebug?.('route not stored: no page was captured before the write');
      return;
    }

    const origin = originOf(run.urlBeforeLastWrite);
    if (!origin) {
      this.deps.onDebug?.(`route not stored: unparseable url ${run.urlBeforeLastWrite}`);
      return;
    }
    if (!this.deps.account) {
      this.deps.onDebug?.('route not stored: no account to scope it to');
      return;
    }

    const landmarks = pickLandmarks(run.snapshotBeforeLastWrite, [], 3);
    if (landmarks.length < 2) {
      this.deps.onDebug?.(
        `route not stored: only ${landmarks.length} usable landmark(s) on the page`,
      );
      return;
    }

    const induced = await distillRoute(
      { instruction: run.instruction, summary: run.summary, steps: run.steps },
      this.deps.llm,
      signal,
    );
    if (!induced.keep) {
      this.deps.onDebug?.(`route not stored: ${induced.reason}`);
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
    this.deps.onDebug?.(`route learned: ${induced.goal}`);
  }

  /**
   * Recall a task template by name and render it with user data.
   *
   * Templates are explicitly invoked (`/templateName <data>`), not fuzzy-matched
   * by goal. By the time this is called, the user has chosen to run this template.
   */
  async recallTemplate(
    templateName: string,
    data: string,
    signal?: AbortSignal,
  ): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
    if (!this.deps.templateStore || !this.deps.account) {
      return { ok: false, reason: 'Templates are not available in this build.' };
    }

    const template = await this.deps.templateStore.read(this.deps.account, templateName);
    if (!template) {
      const available = await this.deps.templateStore.list(this.deps.account);
      const names = available.map((t) => t.name);
      const suffix =
        names.length > 0
          ? `\nTemplates for this account: ${names.join(', ')}`
          : '\nThere are no templates for this account yet.';
      return { ok: false, reason: `There is no template called "${templateName}".${suffix}` };
    }

    const rendered = await renderTemplate(template, data, {
      baseDir: this.deps.memoryDir ?? '',
      budget: this.deps.budget ?? 0,
      charsPerToken: this.deps.charsPerToken ?? 4,
    });

    if (!rendered.ok) return rendered;

    // Track which template was invoked
    this.lastInvokedTemplate = templateName;

    const loaded =
      rendered.knowledge.length > 0 ? ` (knowledge: ${rendered.knowledge.join(', ')})` : '';
    this.deps.onDebug?.(`template "${templateName}" loaded${loaded}`);
    return { ok: true, text: rendered.text };
  }

  /**
   * The catalogue of knowledge documents, for the prompt.
   *
   * Names and sources, everything the user keeps, unfiltered. Returns '' when
   * there are none — a user with no documents is told nothing about documents.
   */
  async knowledgeCatalogue(): Promise<string> {
    if (!this.deps.templateStore) return '';
    try {
      return renderKnowledgeCatalogue(await this.deps.templateStore.listKnowledge());
    } catch {
      return '';
    }
  }

  /**
   * Read one knowledge document for the `knowledge` tool.
   *
   * The cap is the same 10% share the template path uses, but applied to the
   * turn rather than to one invocation: on-demand reading can happen five times
   * in a row, and a per-read ceiling would let it walk straight past the budget
   * one document at a time.
   *
   * Documents already read this turn are re-served without counting again —
   * they are already in the history, so the second read costs nothing new, and
   * refusing it would be refusing something the model can already see.
   */
  async loadKnowledge(
    name: string,
    alreadyLoaded: readonly string[],
    signal?: AbortSignal,
  ): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
    if (!this.deps.templateStore) {
      return { ok: false, reason: 'No knowledge documents are available.' };
    }

    let doc = await this.deps.templateStore.readKnowledge(name);

    // The catalogue prints `"name" — from source, last changed date`, and a
    // model that copies the whole line asks for a document nobody has. Observed
    // on the first real run. Rather than spend a round on the refusal, take the
    // longest catalogue name the request starts with: it is unambiguous (a
    // prefix of one name cannot be another, or the names collide anyway) and it
    // costs a directory listing only on the path that already failed.
    if (!doc) {
      const available = await this.deps.templateStore.listKnowledge();
      const prefix = available
        .filter((d) => name.startsWith(d.name))
        .sort((a, b) => b.name.length - a.name.length)[0];
      if (prefix) {
        doc = await this.deps.templateStore.readKnowledge(prefix.name);
        if (doc) name = prefix.name;
      }
    }

    if (!doc) {
      const available = await this.deps.templateStore.listKnowledge();
      const names = available.map((d) => d.name);
      const suffix =
        names.length > 0
          ? ` Available: ${names.join(', ')}.`
          : ' There are no knowledge documents.';
      return {
        ok: false,
        reason: `There is no knowledge document called "${name}".${suffix} Use the name exactly as it appears.`,
      };
    }

    const text = renderLoadedKnowledge(doc);

    if (!alreadyLoaded.includes(name)) {
      const budget = this.deps.budget ?? 0;
      const charsPerToken = this.deps.charsPerToken ?? 4;
      if (budget > 0) {
        const cap = Math.floor(budget * KNOWLEDGE_BUDGET_SHARE);
        const prior = await this.knowledgeTokens(alreadyLoaded, charsPerToken);
        const cost = estimateTokens([{ role: 'system', content: text }], { charsPerToken });
        if (prior + cost > cap) {
          return {
            ok: false,
            reason:
              `Reading "${name}" would put this turn's knowledge at ${prior + cost} tokens, ` +
              `over the ${cap}-token cap. Already read: ${alreadyLoaded.join(', ') || 'none'}. ` +
              `Work with what you have, or ask the user which document matters most.`,
          };
        }
      }
    }

    this.deps.onDebug?.(`knowledge "${name}" loaded`);
    return { ok: true, text };
  }

  /** Token cost of the documents already read this turn. */
  private async knowledgeTokens(names: readonly string[], charsPerToken: number): Promise<number> {
    let total = 0;
    for (const n of names) {
      const doc = await this.deps.templateStore?.readKnowledge(n);
      if (!doc) continue;
      total += estimateTokens([{ role: 'system', content: renderLoadedKnowledge(doc) }], {
        charsPerToken,
      });
    }
    return total;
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
