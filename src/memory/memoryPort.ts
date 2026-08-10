import { createHash } from 'node:crypto';
import type { LlmClient, RerankProvider, RerankResult } from '../llm/client.js';
import type { Perception } from '../perception/perception.js';
import type { FinishedRun, MemoryPort } from '../kernel/loop.js';
import type { MemoryEntry, MemoryStore } from './memoryStore.js';
import type {
  DenseEmbeddingProvider,
  HybridCandidate,
  RerankCandidateDiagnostic,
  RerankDiagnostic,
  SparseCandidate,
  SparseRetrievalRequest,
} from './jsonlMemoryStore.js';
import type { TemplateStore } from './templateStore.js';
import { distillCorrection } from './distill.js';
import { distillRoute } from './distillRoute.js';
import { distillTemplate } from './distillTemplate.js';
import { checkLandmarks, pickLandmarks } from './landmark.js';
import {
  renderMemories,
  renderRoute,
  renderTemplate,
  renderKnowledgeCatalogue,
  renderKnowledgeEvidence,
  renderLoadedKnowledge,
  KNOWLEDGE_BUDGET_SHARE,
} from './inject.js';
import { estimateTokens } from '../agent/tokenEstimate.js';

export interface MemoryServiceDeps {
  store: MemoryStore & Partial<SparseSearchableStore & HybridSearchableStore>;
  /** Optional remote dense provider. Absent means the existing BM25-only path. */
  embedding?: DenseEmbeddingProvider;
  /** Optional cross-encoder precision gate after scoped retrieval. */
  reranker?: RerankProvider;
  rerankPolicy?: { candidateLimit: number; minScore: number; maxResults: number };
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

interface RerankDiagnosableStore {
  recordRerankDiagnostic(diagnostic: RerankDiagnostic): void;
}

type RetrievalCandidate = SparseCandidate | HybridCandidate;

interface RerankCacheEntry {
  status: RerankDiagnostic['status'];
  scores: ReadonlyMap<string, { rank: number; score: number }>;
}

interface RankedCandidates {
  status: RerankDiagnostic['status'];
  scores: ReadonlyMap<string, { rank: number; score: number }>;
  cacheHit: boolean;
  rerankDurationMs: number;
}

interface CandidateDecision {
  candidate: RetrievalCandidate;
  decision: 'selected' | 'rejected';
  reason: RerankCandidateDiagnostic['reason'];
  rerankRank?: number;
  rerankScore?: number;
}

interface TypedRetrieval {
  site: MemoryEntry[];
  strategy: MemoryEntry[];
  knowledge: RetrievalCandidate[];
  route?: MemoryEntry;
}

interface MaterializedKnowledge {
  text: string;
  names: string[];
}

interface CachedRouteCandidate {
  queryHash: string;
  scopeKey: string;
  entry?: MemoryEntry;
}

const TYPE_ORDER: Record<RetrievalCandidate['kind'], number> = {
  site_knowledge: 0,
  working_strategy: 1,
  knowledge: 2,
  route: 3,
};

const TYPE_POOL_WEIGHTS: Record<RetrievalCandidate['kind'], number> = {
  site_knowledge: 8,
  working_strategy: 8,
  knowledge: 12,
  route: 4,
};

const TYPE_RESULT_LIMITS: Record<RetrievalCandidate['kind'], number> = {
  site_knowledge: 2,
  working_strategy: 2,
  knowledge: 3,
  route: 1,
};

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
  /** Bounded per-process cache: query hash + safe scope fingerprint + source hashes. */
  private readonly rerankCache = new Map<string, RerankCacheEntry>();
  /** The route is revalidated on each page, but its retrieval is cached by scope. */
  private lastRouteCandidate: CachedRouteCandidate | undefined;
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

    const scope = retrievalScope(origin, this.deps.account);
    const retrieved = await this.retrieveTyped(request, scope, ['site_knowledge', 'working_strategy', 'knowledge', 'route'], signal);
    this.lastRouteCandidate = {
      queryHash: sha256(request),
      scopeKey: retrievalScopeKey(scope),
      ...(retrieved.route ? { entry: retrieved.route } : {}),
    };
    const rendered = renderMemories([...retrieved.site, ...retrieved.strategy]);
    const knowledge = await this.materializeKnowledge(retrieved.knowledge);

    // Track which memories were recalled so we can mark their outcome later
    this.trackRecalled(rendered.ids);

    return [rendered.text, knowledge.text].filter(Boolean).join('\n\n');
  }

  /**
   * The R4 semantic tool's first vertical slice: one existing R3 retrieval
   * round, scoped from the live page, with current-source materialization.
   * Query planning and bounded retry belong to R4-2.
   */
  async retrieveEvidence(
    query: string,
    signal?: AbortSignal,
  ): Promise<{ text: string; knowledgeNames: string[]; rounds: 1 }> {
    const url = await this.deps.perception.currentUrl(signal);
    const origin = originOf(url);
    if (!origin) return { text: '', knowledgeNames: [], rounds: 1 };

    const scope = retrievalScope(origin, this.deps.account);
    const retrieved = await this.retrieveTyped(
      query,
      scope,
      ['site_knowledge', 'working_strategy', 'knowledge'],
      signal,
    );
    const memories = renderMemories([...retrieved.site, ...retrieved.strategy]);
    const knowledge = await this.materializeKnowledge(retrieved.knowledge);
    this.trackRecalled(memories.ids);
    this.deps.onDebug?.(
      `semantic evidence retrieval completed in one round (${memories.ids.length} memories, ${knowledge.names.length} knowledge sources)`,
    );
    return {
      text: [memories.text, knowledge.text].filter(Boolean).join('\n\n'),
      knowledgeNames: knowledge.names,
      rounds: 1,
    };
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

  private async retrieveTyped(
    query: string,
    scope: SparseRetrievalRequest['scope'],
    kinds: readonly RetrievalCandidate['kind'][],
    signal?: AbortSignal,
  ): Promise<TypedRetrieval> {
    if (!this.deps.store.searchSparse) return { site: [], strategy: [], knowledge: [] };
    const retrievalStartedAt = Date.now();
    this.startDenseIndex();
    const poolLimits = typePoolLimits(this.deps.rerankPolicy?.candidateLimit ?? 32, kinds);
    const dense = await this.queryDenseVector(query, signal);
    const groups = await Promise.all(
      kinds.map(async (kind) => {
        const request: SparseRetrievalRequest = { query, scope, kinds: [kind], limit: poolLimits[kind] ?? 1 };
        return this.searchCandidates(request, dense);
      }),
    );
    const candidates = groups.flat();
    const retrievalDurationMs = Date.now() - retrievalStartedAt;
    const ranked = await this.rerankCandidates(query, scope, candidates, retrievalDurationMs, signal);
    const decisions = selectTypedCandidates(
      candidates,
      ranked.scores,
      this.deps.rerankPolicy?.minScore,
      this.deps.rerankPolicy?.maxResults ?? 4,
      ranked.status === 'reranker_unavailable',
    );
    this.recordTypedRerankDiagnostic(query, candidates, decisions, ranked, retrievalDurationMs);

    const selected = decisions.filter((item) => item.decision === 'selected').map((item) => item.candidate);
    const site = selected.flatMap((candidate) => candidate.kind === 'site_knowledge' && candidate.memory ? [candidate.memory] : []);
    const strategy = selected.flatMap((candidate) => candidate.kind === 'working_strategy' && candidate.memory ? [candidate.memory] : []);
    const knowledge = selected.filter((candidate) => candidate.kind === 'knowledge');
    const route = selected.find((candidate) => candidate.kind === 'route')?.memory;
    return { site, strategy, knowledge, ...(route ? { route } : {}) };
  }

  private async queryDenseVector(query: string, signal?: AbortSignal): Promise<{ contract: DenseEmbeddingProvider['contract']; vector: Float32Array } | undefined> {
    const provider = this.deps.embedding;
    if (this.denseIndexState !== 'ready' || !provider || !this.deps.store.searchHybrid) return undefined;
    try {
      const vector = await provider.embedQuery(query, signal);
      if (!vector) throw new Error('Embedding query response was invalid.');
      return { contract: provider.contract, vector };
    } catch {
      this.deps.onDebug?.('dense query unavailable; BM25-only retrieval continues');
      return undefined;
    }
  }

  private async searchCandidates(
    request: SparseRetrievalRequest,
    dense: { contract: DenseEmbeddingProvider['contract']; vector: Float32Array } | undefined,
  ): Promise<RetrievalCandidate[]> {
    const sparse = this.deps.store.searchSparse!;
    const hybrid = this.deps.store.searchHybrid;
    if (!dense || !hybrid) return sparse.call(this.deps.store, request);
    return hybrid.call(this.deps.store, request, dense);
  }

  private async rerankCandidates(
    query: string,
    scope: SparseRetrievalRequest['scope'],
    candidates: RetrievalCandidate[],
    retrievalDurationMs: number,
    signal?: AbortSignal,
  ): Promise<RankedCandidates> {
    const reranker = this.deps.reranker;
    const policy = this.deps.rerankPolicy;
    if (!reranker || !policy) return { status: 'empty', scores: new Map(), cacheHit: false, rerankDurationMs: 0 };

    const policyHash = sha256(JSON.stringify({ contract: reranker.contract, policy }));
    const queryHash = sha256(query);
    const cacheKey = sha256(JSON.stringify({
      queryHash,
      scope,
      policyHash,
      candidates: candidates.map((candidate) => [candidate.unitId, candidate.contentHash, candidate.indexHash]),
    }));
    const cached = this.rerankCache.get(cacheKey);
    if (cached) {
      return { status: cached.status, scores: cached.scores, cacheHit: true, rerankDurationMs: 0 };
    }

    const startedAt = Date.now();
    if (candidates.length === 0) {
      const entry: RerankCacheEntry = { status: 'empty', scores: new Map() };
      this.rememberRerank(cacheKey, entry);
      return { status: entry.status, scores: entry.scores, cacheHit: false, rerankDurationMs: Date.now() - startedAt };
    }

    try {
      const ranked = await reranker.rerank(
        query,
        candidates.map((candidate) => ({ unitId: candidate.unitId, text: candidate.retrievalText })),
        signal,
      );
      const scores = rankScores(candidates, ranked);
      const status = [...scores.values()].some((result) => result.score >= policy.minScore) ? 'selected' : 'empty';
      const entry: RerankCacheEntry = {
        status,
        scores,
      };
      this.rememberRerank(cacheKey, entry);
      return { status: entry.status, scores: entry.scores, cacheHit: false, rerankDurationMs: Date.now() - startedAt };
    } catch {
      const entry: RerankCacheEntry = { status: 'reranker_unavailable', scores: new Map() };
      this.rememberRerank(cacheKey, entry);
      this.deps.onDebug?.('rerank unavailable; memory injection skipped');
      return { status: entry.status, scores: entry.scores, cacheHit: false, rerankDurationMs: Date.now() - startedAt };
    }
  }

  private recordTypedRerankDiagnostic(
    query: string,
    candidates: readonly RetrievalCandidate[],
    decisions: readonly CandidateDecision[],
    ranked: RankedCandidates,
    retrievalDurationMs: number,
  ): void {
    const reranker = this.deps.reranker;
    const policy = this.deps.rerankPolicy;
    if (!reranker || !policy) return;
    const diagnostics = decisions.map((item) => ({
      ...candidateDiagnostic(item.candidate),
      ...(item.rerankRank !== undefined ? { rerankRank: item.rerankRank } : {}),
      ...(item.rerankScore !== undefined ? { rerankScore: item.rerankScore } : {}),
      decision: item.decision,
      reason: ranked.status === 'reranker_unavailable' ? 'reranker_unavailable' as const : item.reason,
    }));
    const effectiveStatus = ranked.status === 'reranker_unavailable'
      ? ranked.status
      : decisions.some((item) => item.decision === 'selected') ? 'selected' : 'empty';
    this.recordRerankDiagnostic({
      queryHash: sha256(query),
      provider: reranker.contract.provider,
      model: reranker.contract.model,
      version: reranker.contract.version,
      policyHash: sha256(JSON.stringify({ contract: reranker.contract, policy })),
      status: effectiveStatus,
      ...candidateStageCounts(candidates),
      candidateCount: candidates.length,
      rerankedCount: ranked.scores.size,
      selectedCount: decisions.filter((item) => item.decision === 'selected').length,
      retrievalDurationMs,
      rerankDurationMs: ranked.rerankDurationMs,
      durationMs: retrievalDurationMs + ranked.rerankDurationMs,
      cacheHit: ranked.cacheHit,
      candidates: diagnostics,
    });
  }

  private async materializeKnowledge(candidates: readonly RetrievalCandidate[]): Promise<MaterializedKnowledge> {
    if (!this.deps.templateStore || candidates.length === 0) return { text: '', names: [] };
    const selected = candidates.flatMap((candidate) => candidate.knowledgeChunkId ? [candidate] : []);
    const evidence = await this.deps.templateStore.readKnowledgeEvidence(selected.map((candidate) => candidate.knowledgeChunkId!));
    const byId = new Map(evidence.map((chunk) => [chunk.id, chunk]));
    const valid = selected.flatMap((candidate) => {
      const chunk = byId.get(candidate.knowledgeChunkId!);
      return chunk && chunk.contentHash === candidate.contentHash ? [chunk] : [];
    });
    if (valid.length === 0) return { text: '', names: [] };
    const budget = this.deps.budget ?? 0;
    if (budget <= 0) {
      return {
        text: renderKnowledgeEvidence(valid),
        names: uniqueStrings(valid.map((chunk) => chunk.name)),
      };
    }
    const cap = Math.floor(budget * KNOWLEDGE_BUDGET_SHARE);
    const accepted = [] as typeof valid;
    for (const chunk of valid) {
      const next = [...accepted, chunk];
      const tokens = estimateTokens([{ role: 'system', content: renderKnowledgeEvidence(next) }], {
        charsPerToken: this.deps.charsPerToken ?? 4,
      });
      if (tokens <= cap) accepted.push(chunk);
    }
    return {
      text: renderKnowledgeEvidence(accepted),
      names: uniqueStrings(accepted.map((chunk) => chunk.name)),
    };
  }

  private trackRecalled(ids: readonly string[]): void {
    this.lastRecalledIds = uniqueStrings([...this.lastRecalledIds, ...ids]);
  }

  private rememberRerank(key: string, entry: RerankCacheEntry): void {
    this.rerankCache.set(key, entry);
    if (this.rerankCache.size <= 64) return;
    const oldest = this.rerankCache.keys().next().value;
    if (oldest) this.rerankCache.delete(oldest);
  }

  private recordRerankDiagnostic(diagnostic: RerankDiagnostic): void {
    const store = this.deps.store as Partial<RerankDiagnosableStore>;
    store.recordRerankDiagnostic?.(diagnostic);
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

    const scope = retrievalScope(origin, this.deps.account);
    const queryHash = sha256(request);
    const scopeKey = retrievalScopeKey(scope);
    let entry = this.lastRouteCandidate?.queryHash === queryHash && this.lastRouteCandidate.scopeKey === scopeKey
      ? this.lastRouteCandidate.entry
      : undefined;
    if (!entry) {
      const retrieved = await this.retrieveTyped(request, scope, ['route'], signal);
      entry = retrieved.route;
      this.lastRouteCandidate = { queryHash, scopeKey, ...(entry ? { entry } : {}) };
    }
    if (!entry?.route) return '';

    const route = entry.route;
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

    this.deps.onDebug?.(`route "${route.goal}" applied after typed retrieval and landmark validation`);
    const rendered = renderRoute(entry);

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

function rankScores(
  candidates: readonly RetrievalCandidate[],
  ranked: readonly RerankResult[],
): ReadonlyMap<string, { rank: number; score: number }> {
  const candidateById = new Map(candidates.map((candidate) => [candidate.unitId, candidate]));
  if (ranked.length !== candidates.length || ranked.some((result) => !candidateById.has(result.unitId))) {
    throw new Error('Rerank result did not cover the retrieval candidate set.');
  }
  const sorted = [...ranked].sort((left, right) => {
    const score = right.score - left.score;
    if (score !== 0) return score;
    const leftCandidate = candidateById.get(left.unitId)!;
    const rightCandidate = candidateById.get(right.unitId)!;
    return fusedOrder(leftCandidate) - fusedOrder(rightCandidate) || left.unitId.localeCompare(right.unitId);
  });
  return new Map(sorted.map((result, index) => [result.unitId, { rank: index + 1, score: result.score }]));
}

function selectTypedCandidates(
  candidates: readonly RetrievalCandidate[],
  scores: ReadonlyMap<string, { rank: number; score: number }>,
  minScore: number | undefined,
  memoryLimit: number,
  rerankerUnavailable: boolean,
): CandidateDecision[] {
  const selectedByKind: Record<RetrievalCandidate['kind'], number> = {
    site_knowledge: 0, working_strategy: 0, knowledge: 0, route: 0,
  };
  let selectedMemory = 0;
  const ordered = [...candidates].sort((left, right) => {
    const leftScore = scores.get(left.unitId);
    const rightScore = scores.get(right.unitId);
    if (leftScore && rightScore && leftScore.score !== rightScore.score) return rightScore.score - leftScore.score;
    if (leftScore && !rightScore) return -1;
    if (!leftScore && rightScore) return 1;
    const type = TYPE_ORDER[left.kind] - TYPE_ORDER[right.kind];
    return type !== 0 ? type : fusedOrder(left) - fusedOrder(right) || left.unitId.localeCompare(right.unitId);
  });
  return ordered.map((candidate) => {
    const ranked = scores.get(candidate.unitId);
    const rejectedByScore = minScore !== undefined && ranked !== undefined && ranked.score < minScore;
    const authoritativeSource = candidate.kind !== 'knowledge' || !candidate.source?.startsWith('synthetic://');
    const memory = candidate.kind === 'site_knowledge' || candidate.kind === 'working_strategy';
    const withinKind = selectedByKind[candidate.kind] < TYPE_RESULT_LIMITS[candidate.kind];
    const withinMemory = !memory || selectedMemory < memoryLimit;
    const selected = !rerankerUnavailable && !rejectedByScore && authoritativeSource && withinKind && withinMemory;
    if (selected) {
      selectedByKind[candidate.kind]++;
      if (memory) selectedMemory++;
    }
    return {
      candidate,
      decision: selected ? 'selected' : 'rejected',
      reason: selected
        ? 'selected'
        : rerankerUnavailable
          ? 'reranker_unavailable'
          : rejectedByScore
            ? 'below_relevance_threshold'
            : 'selection_limit',
      ...(ranked ? { rerankRank: ranked.rank, rerankScore: ranked.score } : {}),
    };
  });
}

function typePoolLimits(
  total: number,
  kinds: readonly RetrievalCandidate['kind'][],
): Partial<Record<RetrievalCandidate['kind'], number>> {
  const unique = [...new Set(kinds)];
  const weightTotal = unique.reduce((sum, kind) => sum + TYPE_POOL_WEIGHTS[kind], 0);
  if (weightTotal === 0 || total <= 0) return {};
  const limits = Object.fromEntries(unique.map((kind) => [kind, Math.floor(total * TYPE_POOL_WEIGHTS[kind] / weightTotal)])) as Partial<Record<RetrievalCandidate['kind'], number>>;
  let assigned = unique.reduce((sum, kind) => sum + (limits[kind] ?? 0), 0);
  for (const kind of unique.sort((left, right) => {
    const leftRemainder = total * TYPE_POOL_WEIGHTS[left] % weightTotal;
    const rightRemainder = total * TYPE_POOL_WEIGHTS[right] % weightTotal;
    return rightRemainder - leftRemainder || TYPE_ORDER[left] - TYPE_ORDER[right];
  })) {
    if (assigned >= total) break;
    limits[kind] = (limits[kind] ?? 0) + 1;
    assigned++;
  }
  return limits;
}

function retrievalScope(origin: string, account: string | undefined): SparseRetrievalRequest['scope'] {
  return account
    ? { origin, account: { status: 'identified', id: account } }
    : { origin, account: { status: 'unavailable' } };
}

function retrievalScopeKey(scope: SparseRetrievalRequest['scope']): string {
  return sha256(JSON.stringify(scope));
}

function candidateDiagnostic(candidate: RetrievalCandidate): Omit<RerankCandidateDiagnostic, 'decision' | 'reason' | 'rerankRank' | 'rerankScore'> {
  return {
    unitId: candidate.unitId,
    kind: candidate.kind,
    ...(candidate.lexicalRank !== undefined ? { lexicalRank: candidate.lexicalRank } : {}),
    ...(candidate.lexicalScore !== undefined ? { lexicalScore: candidate.lexicalScore } : {}),
    ...('denseRank' in candidate && candidate.denseRank !== undefined ? { denseRank: candidate.denseRank } : {}),
    ...('denseScore' in candidate && candidate.denseScore !== undefined ? { denseScore: candidate.denseScore } : {}),
    ...('fusedRank' in candidate ? { fusedRank: candidate.fusedRank } : {}),
    ...('rrfScore' in candidate ? { rrfScore: candidate.rrfScore } : {}),
  };
}

function fusedOrder(candidate: RetrievalCandidate): number {
  return 'fusedRank' in candidate ? candidate.fusedRank : candidate.lexicalRank;
}

function candidateStageCounts(candidates: readonly RetrievalCandidate[]): {
  lexicalCount: number;
  denseCount: number;
  fusedCount: number;
} {
  return {
    lexicalCount: candidates.filter((candidate) => candidate.lexicalRank !== undefined).length,
    denseCount: candidates.filter((candidate) => 'denseRank' in candidate && candidate.denseRank !== undefined).length,
    fusedCount: candidates.filter((candidate) => 'fusedRank' in candidate).length,
  };
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}
