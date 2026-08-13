import type { LlmClient, RerankProvider } from '../../../runtime/llm/client.js';
import type { EvidencePack } from './evidencePack.js';
import type { MemoryEntry, MemoryStore } from '../storage/memoryStore.js';
import type { MemorySearchIndex } from '../storage/memorySearchIndex.js';
import type {
  DenseEmbeddingProvider,
  RerankDiagnostic,
  SparseRetrievalRequest,
} from '../storage/retrievalTypes.js';
import type { KnowledgeEvidenceChunk, KnowledgeStore } from '../knowledge/knowledgeStore.js';
import type { PageMemoryContext } from '../pageContext.js';
import {
  candidateStageCounts,
  candidateDiagnostic,
  fuseProfiledCandidates,
  rankScores,
  selectTypedCandidates,
  typePoolLimits,
  type CandidateDecision,
  type RankedCandidates,
  type RetrievalCandidate,
} from './ranking.js';
import {
  MAX_CONTROLLER_EVIDENCE_PER_INTENT,
  MAX_CONTROLLER_ROUNDS,
  addExplicitNegationConflicts,
  controllerEvidenceForJudge,
  diagnosticQueries,
  evidenceName,
  fallbackRetryPlan,
  identityPlan,
  materiallyDifferentPlan,
  missingEvidenceSummary,
  outcomeStatus,
  parseEvidenceAssessment,
  parseRetrievalPlan,
  selectedEvidenceIds,
  sha256,
  unavailableAssessment,
  uniqueStrings,
  validRetryPlan,
  type ControllerEvidence,
  type ControllerRoundDiagnostic,
  type EvidenceAssessment,
  type RetrievalAttributionTrace,
  type RetrievalControllerDiagnostic,
  type RetrievalPlan,
  type RetrievalStageSpan,
} from './protocol.js';
import { EVIDENCE_JUDGE_SYSTEM, RETRIEVAL_PLANNER_SYSTEM } from './prompt.js';
import {
  RetrievalAttribution,
  type AttributionContext,
} from './attribution.js';
import {
  buildEvidencePack,
  emptyEvidencePack,
  knowledgeEvidence,
  memoryEvidence,
  mergeControllerEvidence,
  routeEvidence,
} from './evidenceAssembly.js';

export interface RetrievalControllerDeps {
  store: MemoryStore;
  searchIndex?: MemorySearchIndex;
  embedding?: DenseEmbeddingProvider;
  reranker?: RerankProvider;
  rerankPolicy?: { candidateLimit: number; minScore: number; maxResults: number };
  knowledgeStore?: KnowledgeStore;
  pageContext: PageMemoryContext;
  llm: LlmClient;
  account?: string;
  onDebug?: (message: string) => void;
  onRetrievalDiagnostic?: (diagnostic: RetrievalControllerDiagnostic) => void;
  onRetrievalAttribution?: (trace: RetrievalAttributionTrace) => void;
}

interface RerankCacheEntry {
  status: RerankDiagnostic['status'];
  scores: ReadonlyMap<string, { rank: number; score: number }>;
}

export interface TypedRetrieval {
  site: MemoryEntry[];
  strategy: MemoryEntry[];
  knowledge: RetrievalCandidate[];
  route?: MemoryEntry;
}

export interface RetrievalControllerResult {
  pack: EvidencePack;
  knowledgeNames: string[];
}

export interface CachedRouteCandidate {
  queryHash: string;
  scopeKey: string;
  retrievalRunId?: string;
  entry?: MemoryEntry;
}

/**
 * Owns the bounded planner → retrieve → judge policy and its retrieval state.
 * Route/template persistence and correction distillation remain in MemoryService.
 */
export class RetrievalController {
  /** Dense indexing never holds up a browser turn. */
  private denseIndexState: 'idle' | 'building' | 'ready' | 'error' = 'idle';
  /** Bounded per-process cache: query hash + safe scope fingerprint + source hashes. */
  private readonly rerankCache = new Map<string, RerankCacheEntry>();
  private readonly attribution: RetrievalAttribution;

  constructor(
    private readonly deps: RetrievalControllerDeps,
    private readonly onRouteCandidate: (candidate: CachedRouteCandidate) => void,
  ) {
    this.attribution = new RetrievalAttribution(deps.onRetrievalAttribution);
  }

  async retrieveEvidence(
    query: string,
    task: string,
    signal?: AbortSignal,
  ): Promise<RetrievalControllerResult> {
    const trace = this.attribution.begin(query);
    const url = await this.deps.pageContext.currentUrl(signal);
    const origin = originOf(url);
    if (!origin) {
      this.attribution.finish(trace, 'no_reliable_evidence', 1, 'origin_unavailable');
      return {
        pack: emptyEvidencePack(trace.retrievalRunId),
        knowledgeNames: [],
      };
    }

    const scope = retrievalScope(origin, this.deps.account);
    const plannerStarted = Date.now();
    const plannerRetriesBefore = providerRetryCount(this.deps.llm);
    const planned = await this.planRetrieval(query, signal);
    const plan = planned.plan;
    this.attribution.addStage(trace, 'planner', plannerStarted, planned.fallbackReason ? 'fallback' : 'ok', {
      providerRetries: providerRetryCount(this.deps.llm) - plannerRetriesBefore,
      ...(planned.fallbackReason ? { fallbackReason: planned.fallbackReason } : {}),
    });
    const firstRoundStarted = Date.now();
    const firstEvidence = await this.retrieveControllerRound(plan, scope, 1, signal, trace);
    const firstJudgeStarted = Date.now();
    const firstJudgeRetriesBefore = providerRetryCount(this.deps.llm);
    const firstJudged = await this.assessEvidence(query, plan, firstEvidence, true, signal);
    const firstAssessment = firstJudged.assessment;
    this.attribution.addStage(trace, 'evidence_judge', firstJudgeStarted, firstJudged.fallbackReason ? 'fallback' : 'ok', {
      round: 1,
      providerRetries: providerRetryCount(this.deps.llm) - firstJudgeRetriesBefore,
      ...(firstJudged.fallbackReason ? { fallbackReason: firstJudged.fallbackReason } : {}),
    });
    this.attribution.addStage(trace, 'round_wall', firstRoundStarted, 'ok', { round: 1 });
    const diagnostics: ControllerRoundDiagnostic[] = [{
      round: 1,
      queries: diagnosticQueries(plan),
      candidateIds: firstEvidence.map((item) => item.evidenceId),
      assessment: firstAssessment,
    }];

    let finalEvidence = firstEvidence;
    let finalAssessment = firstAssessment;
    let rounds: 1 | 2 = 1;
    let retryAttempted = false;
    let retryReason = firstAssessment.status === 'insufficient'
      ? missingEvidenceSummary(firstAssessment)
      : 'first-round evidence was terminal';

    const proposedRetry = firstAssessment.status === 'insufficient'
      ? validRetryPlan(firstAssessment.retryPlan, plan)
      : undefined;
    const retryPlan = proposedRetry && materiallyDifferentPlan(plan, proposedRetry)
      ? proposedRetry
      : firstAssessment.status === 'insufficient'
        ? fallbackRetryPlan(firstAssessment, plan)
        : undefined;
    if (retryPlan && materiallyDifferentPlan(plan, retryPlan)) {
      retryAttempted = true;
      rounds = MAX_CONTROLLER_ROUNDS;
      const secondRoundStarted = Date.now();
      const secondEvidence = await this.retrieveControllerRound(retryPlan, scope, 2, signal, trace);
      finalEvidence = mergeControllerEvidence([...firstEvidence, ...secondEvidence]);
      const secondJudgeStarted = Date.now();
      const secondJudgeRetriesBefore = providerRetryCount(this.deps.llm);
      const secondJudged = await this.assessEvidence(query, plan, finalEvidence, false, signal);
      finalAssessment = secondJudged.assessment;
      this.attribution.addStage(trace, 'evidence_judge', secondJudgeStarted, secondJudged.fallbackReason ? 'fallback' : 'ok', {
        round: 2,
        providerRetries: providerRetryCount(this.deps.llm) - secondJudgeRetriesBefore,
        ...(secondJudged.fallbackReason ? { fallbackReason: secondJudged.fallbackReason } : {}),
      });
      this.attribution.addStage(trace, 'round_wall', secondRoundStarted, 'ok', { round: 2 });
      diagnostics.push({
        round: 2,
        queries: diagnosticQueries(retryPlan),
        candidateIds: secondEvidence.map((item) => item.evidenceId),
        assessment: finalAssessment,
      });
    } else if (firstAssessment.status === 'insufficient') {
      retryReason = 'no materially different bounded retry could be constructed';
    }

    const status = outcomeStatus(finalAssessment);
    const selectedIds = selectedEvidenceIds(finalAssessment, status);
    const selected = finalEvidence.filter((item) => selectedIds.has(item.evidenceId));
    const pack = buildEvidencePack(trace.retrievalRunId, selected, finalAssessment.conflicts, status, rounds);
    const route = selected.find((item) => item.kind === 'route')?.memory;
    const searchedRoute = diagnostics.some((round) => round.queries.some((item) => item.kinds.includes('route')));
    if (searchedRoute) {
      this.onRouteCandidate({
        queryHash: sha256(task),
        scopeKey: retrievalScopeKey(scope),
        retrievalRunId: trace.retrievalRunId,
        ...(route ? { entry: route } : {}),
      });
    }
    const knowledgeNames = uniqueStrings(selected.flatMap((item) => (
      item.kind === 'knowledge' ? [evidenceName(item)] : []
    )));
    const diagnostic: RetrievalControllerDiagnostic = {
      originalNeed: query,
      plan,
      rounds: diagnostics,
      retry: { attempted: retryAttempted, reason: retryReason || 'no materially different retry was proposed' },
      finalStatus: status,
    };
    this.attribution.markReturned(trace, pack);
    this.attribution.finish(
      trace,
      status,
      rounds,
      status === 'no_reliable_evidence'
        ? 'evidence_insufficient_after_bounded_retrieval'
        : undefined,
    );
    this.deps.onRetrievalDiagnostic?.(diagnostic);
    return {
      pack,
      knowledgeNames,
    };
  }

  private async planRetrieval(
    query: string,
    signal?: AbortSignal,
  ): Promise<{ plan: RetrievalPlan; fallbackReason?: string }> {
    try {
      const response = await this.deps.llm.chat(
        [
          { role: 'system', content: RETRIEVAL_PLANNER_SYSTEM },
          { role: 'user', content: JSON.stringify({ retrievalNeed: query }) },
        ],
        [],
        { ...(signal ? { signal } : {}) },
      );
      const parsed = parseRetrievalPlan(response.text ?? '', query);
      return parsed
        ? { plan: parsed }
        : { plan: identityPlan(query), fallbackReason: 'planner_output_invalid_identity_fallback' };
    } catch {
      return { plan: identityPlan(query), fallbackReason: 'planner_unavailable_identity_fallback' };
    }
  }

  private async retrieveControllerRound(
    plan: RetrievalPlan,
    scope: SparseRetrievalRequest['scope'],
    round: 1 | 2,
    signal?: AbortSignal,
    trace?: RetrievalAttributionTrace,
  ): Promise<ControllerEvidence[]> {
    const totalBudget = this.deps.rerankPolicy?.candidateLimit ?? 32;
    const perIntentBudget = Math.max(1, Math.floor(totalBudget / Math.max(1, plan.intents.length)));
    const groups = await Promise.all(plan.intents.map(async (intent) => {
      const attribution = trace ? { trace, round, intentId: intent.intentId } : undefined;
      const retrieved = await this.retrieveTyped(intent.query, scope, intent.kinds, signal, perIntentBudget, attribution, true);
      const materializationStarted = Date.now();
      const knowledge = await this.materializeKnowledgeChunks(retrieved.knowledge);
      if (trace) {
        this.attribution.addStage(
          trace,
          'knowledge_materialization',
          materializationStarted,
          retrieved.knowledge.length > 0 && knowledge.length === 0 ? 'fallback' : knowledge.length > 0 ? 'ok' : 'empty',
          {
            round,
            intentId: intent.intentId,
            ...(retrieved.knowledge.length > knowledge.length
              ? { fallbackReason: 'knowledge_source_missing_or_content_hash_changed' }
              : {}),
          },
        );
      }
      const memoryItems = [...retrieved.site, ...retrieved.strategy].map((entry) => memoryEvidence(entry, intent.intentId, round));
      const knowledgeItems = knowledge.map((chunk) => knowledgeEvidence(chunk, intent.intentId, round));
      const routeItems = retrieved.route ? [routeEvidence(retrieved.route, intent.intentId, round)] : [];
      return [...memoryItems, ...knowledgeItems, ...routeItems].slice(0, MAX_CONTROLLER_EVIDENCE_PER_INTENT);
    }));
    return mergeControllerEvidence(groups.flat());
  }

  private async assessEvidence(
    originalNeed: string,
    plan: RetrievalPlan,
    evidence: ControllerEvidence[],
    allowRetry: boolean,
    signal?: AbortSignal,
  ): Promise<{ assessment: EvidenceAssessment; fallbackReason?: string }> {
    try {
      const response = await this.deps.llm.chat(
        [
          { role: 'system', content: EVIDENCE_JUDGE_SYSTEM },
          {
            role: 'user',
            content: JSON.stringify({
              originalNeed,
              allowRetry,
              plan,
              evidence: evidence.map(controllerEvidenceForJudge),
            }),
          },
        ],
        [],
        { ...(signal ? { signal } : {}) },
      );
      const parsed = parseEvidenceAssessment(response.text ?? '', originalNeed, plan, evidence, allowRetry);
      return parsed
        ? { assessment: addExplicitNegationConflicts(parsed, evidence) }
        : {
            assessment: addExplicitNegationConflicts(unavailableAssessment(plan, evidence), evidence),
            fallbackReason: 'judge_output_invalid_fail_closed',
          };
    } catch {
      return {
        assessment: addExplicitNegationConflicts(unavailableAssessment(plan, evidence), evidence),
        fallbackReason: 'judge_unavailable_fail_closed',
      };
    }
  }

  private startDenseIndex(): void {
    const provider = this.deps.embedding;
    const searchIndex = this.deps.searchIndex;
    if (!provider || !searchIndex || this.denseIndexState !== 'idle') return;

    this.denseIndexState = 'building';
    void searchIndex.synchronizeDenseIndex(provider)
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

  async retrieveTyped(
    query: string,
    scope: SparseRetrievalRequest['scope'],
    kinds: readonly RetrievalCandidate['kind'][],
    signal?: AbortSignal,
    candidateLimit = this.deps.rerankPolicy?.candidateLimit ?? 32,
    attribution?: AttributionContext,
    judgeWillValidate = false,
  ): Promise<TypedRetrieval> {
    if (!this.deps.searchIndex) return { site: [], strategy: [], knowledge: [] };
    const retrievalStartedAt = Date.now();
    this.startDenseIndex();
    const poolLimits = typePoolLimits(candidateLimit, kinds);
    const dense = await this.queryDenseVector(query, signal, attribution);
    const groups = await Promise.all(
      kinds.map(async (kind) => {
        const request: SparseRetrievalRequest = { query, scope, kinds: [kind], limit: poolLimits[kind] ?? 1 };
        return this.searchCandidates(request, dense, attribution);
      }),
    );
    const candidates = groups.flat();
    const retrievalDurationMs = Date.now() - retrievalStartedAt;
    const ranked = await this.rerankCandidates(query, scope, candidates, signal, attribution, judgeWillValidate);
    const decisions = selectTypedCandidates(
      candidates,
      ranked.scores,
      judgeWillValidate ? undefined : this.deps.rerankPolicy?.minScore,
      this.deps.rerankPolicy?.maxResults ?? 4,
      ranked.status === 'reranker_unavailable',
    );
    this.recordTypedRerankDiagnostic(query, candidates, decisions, ranked, retrievalDurationMs);
    if (attribution) this.attribution.recordCandidates(attribution, candidates, decisions, ranked);

    const selected = decisions.filter((item) => item.decision === 'selected').map((item) => item.candidate);
    const site = selected.flatMap((candidate) => candidate.kind === 'site_knowledge' && candidate.memory ? [candidate.memory] : []);
    const strategy = selected.flatMap((candidate) => candidate.kind === 'working_strategy' && candidate.memory ? [candidate.memory] : []);
    const knowledge = selected.filter((candidate) => candidate.kind === 'knowledge');
    const route = selected.find((candidate) => candidate.kind === 'route')?.memory;
    return { site, strategy, knowledge, ...(route ? { route } : {}) };
  }

  private async queryDenseVector(
    query: string,
    signal?: AbortSignal,
    attribution?: AttributionContext,
  ): Promise<{ contract: DenseEmbeddingProvider['contract']; vector: Float32Array } | undefined> {
    const provider = this.deps.embedding;
    if (this.denseIndexState !== 'ready' || !provider || !this.deps.searchIndex) {
      if (attribution && provider) {
        this.attribution.addStage(attribution.trace, 'query_embedding', Date.now(), 'fallback', {
          round: attribution.round,
          intentId: attribution.intentId,
          fallbackReason: this.denseIndexState === 'error'
            ? 'dense_index_unavailable_bm25_fallback'
            : 'dense_index_not_ready_bm25_fallback',
        });
      }
      return undefined;
    }
    const startedAt = Date.now();
    const retriesBefore = providerRetryCount(provider);
    try {
      const vector = await provider.embedQuery(query, signal);
      if (!vector) throw new Error('Embedding query response was invalid.');
      this.attribution.addStage(attribution?.trace, 'query_embedding', startedAt, 'ok', {
        round: attribution?.round,
        intentId: attribution?.intentId,
        providerRetries: Math.max(0, providerRetryCount(provider) - retriesBefore),
      });
      return { contract: provider.contract, vector };
    } catch {
      this.attribution.addStage(attribution?.trace, 'query_embedding', startedAt, 'fallback', {
        round: attribution?.round,
        intentId: attribution?.intentId,
        providerRetries: Math.max(0, providerRetryCount(provider) - retriesBefore),
        fallbackReason: 'embedding_unavailable_bm25_fallback',
      });
      this.deps.onDebug?.('dense query unavailable; BM25-only retrieval continues');
      return undefined;
    }
  }

  private async searchCandidates(
    request: SparseRetrievalRequest,
    dense: { contract: DenseEmbeddingProvider['contract']; vector: Float32Array } | undefined,
    attribution?: AttributionContext,
  ): Promise<RetrievalCandidate[]> {
    const searchIndex = this.deps.searchIndex;
    if (!searchIndex) return [];
    if (!dense) {
      const startedAt = Date.now();
      const result = await searchIndex.searchSparse(request);
      this.attribution.addStage(attribution?.trace, 'scoped_sparse_retrieval', startedAt, result.length > 0 ? 'ok' : 'empty', {
        round: attribution?.round,
        intentId: attribution?.intentId,
      });
      return result;
    }
    const sparseStarted = Date.now();
    const sparsePromise = searchIndex.searchSparse(request).then((result) => {
      this.attribution.addStage(attribution?.trace, 'scoped_sparse_retrieval', sparseStarted, result.length > 0 ? 'ok' : 'empty', {
        round: attribution?.round, intentId: attribution?.intentId,
      });
      return result;
    });
    const denseStarted = Date.now();
    const densePromise = searchIndex.searchDense(request, dense).then((result) => {
      this.attribution.addStage(attribution?.trace, 'scoped_dense_retrieval', denseStarted, result.length > 0 ? 'ok' : 'fallback', {
        round: attribution?.round,
        intentId: attribution?.intentId,
        ...(result.length === 0 ? { fallbackReason: 'dense_empty_or_invalid_index_bm25_continues' } : {}),
      });
      return result;
    });
    const [lexical, semantic] = await Promise.all([sparsePromise, densePromise]);
    const rrfStarted = Date.now();
    const fused = fuseProfiledCandidates(lexical, semantic).slice(0, request.limit);
    this.attribution.addStage(attribution?.trace, 'rrf', rrfStarted, fused.length > 0 ? 'ok' : 'empty', {
      round: attribution?.round, intentId: attribution?.intentId,
    });
    return fused;
  }

  private async rerankCandidates(
    query: string,
    scope: SparseRetrievalRequest['scope'],
    candidates: RetrievalCandidate[],
    signal?: AbortSignal,
    attribution?: AttributionContext,
    rankingOnly = false,
  ): Promise<RankedCandidates> {
    const reranker = this.deps.reranker;
    const policy = this.deps.rerankPolicy;
    if (!reranker || !policy) {
      this.attribution.addStage(attribution?.trace, 'rerank', Date.now(), 'fallback', {
        round: attribution?.round,
        intentId: attribution?.intentId,
        fallbackReason: 'reranker_not_configured_bm25_order',
      });
      return { status: 'empty', scores: new Map(), cacheHit: false, rerankDurationMs: 0 };
    }

    const policyHash = sha256(JSON.stringify({ contract: reranker.contract, policy }));
    const queryHash = sha256(query);
    const cacheKey = sha256(JSON.stringify({
      queryHash,
      scope,
      policyHash,
      rankingOnly,
      candidates: candidates.map((candidate) => [candidate.unitId, candidate.contentHash, candidate.indexHash]),
    }));
    const cached = this.rerankCache.get(cacheKey);
    if (cached) {
      this.attribution.addStage(attribution?.trace, 'rerank', Date.now(), 'cache_hit', {
        round: attribution?.round, intentId: attribution?.intentId, cacheHit: true,
      });
      return { status: cached.status, scores: cached.scores, cacheHit: true, rerankDurationMs: 0 };
    }

    const startedAt = Date.now();
    const retriesBefore = providerRetryCount(reranker);
    if (candidates.length === 0) {
      const entry: RerankCacheEntry = { status: 'empty', scores: new Map() };
      this.rememberRerank(cacheKey, entry);
      this.attribution.addStage(attribution?.trace, 'rerank', startedAt, 'empty', {
        round: attribution?.round, intentId: attribution?.intentId,
      });
      return { status: entry.status, scores: entry.scores, cacheHit: false, rerankDurationMs: Date.now() - startedAt };
    }

    try {
      const ranked = await reranker.rerank(
        query,
        candidates.map((candidate) => ({ unitId: candidate.unitId, text: candidate.retrievalText })),
        signal,
      );
      const scores = rankScores(candidates, ranked);
      // qwen relevance scores are relative within one request and explicitly
      // not calibrated across requests. A Controller judge can therefore use
      // rerank as ordering and make the support/abstention decision itself;
      // proactive memory recall keeps the calibrated absolute floor.
      const status = rankingOnly || [...scores.values()].some((result) => result.score >= policy.minScore)
        ? 'selected'
        : 'empty';
      const entry: RerankCacheEntry = {
        status,
        scores,
      };
      this.rememberRerank(cacheKey, entry);
      this.attribution.addStage(attribution?.trace, 'rerank', startedAt, status === 'selected' ? 'ok' : 'empty', {
        round: attribution?.round,
        intentId: attribution?.intentId,
        providerRetries: Math.max(0, providerRetryCount(reranker) - retriesBefore),
      });
      return { status: entry.status, scores: entry.scores, cacheHit: false, rerankDurationMs: Date.now() - startedAt };
    } catch {
      const entry: RerankCacheEntry = { status: 'reranker_unavailable', scores: new Map() };
      this.rememberRerank(cacheKey, entry);
      this.attribution.addStage(attribution?.trace, 'rerank', startedAt, 'fallback', {
        round: attribution?.round,
        intentId: attribution?.intentId,
        providerRetries: Math.max(0, providerRetryCount(reranker) - retriesBefore),
        fallbackReason: 'reranker_unavailable_no_memory_injection',
      });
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

  /** Kernel advances only evidence that actually crossed assembly/utilization. */
  recordEvidenceLifecycle(
    retrievalRunId: string,
    phase: 'injected' | 'used',
    evidenceIds: readonly string[],
  ): void {
    this.attribution.recordEvidenceLifecycle(retrievalRunId, phase, evidenceIds);
  }

  private async materializeKnowledgeChunks(
    candidates: readonly RetrievalCandidate[],
  ): Promise<KnowledgeEvidenceChunk[]> {
    if (!this.deps.knowledgeStore || candidates.length === 0) return [];
    const selected = candidates.flatMap((candidate) => candidate.knowledgeChunkId ? [candidate] : []);
    const evidence = await this.deps.knowledgeStore.readKnowledgeEvidence(selected.map((candidate) => candidate.knowledgeChunkId!));
    const byId = new Map(evidence.map((chunk) => [chunk.id, chunk]));
    const valid = selected.flatMap((candidate) => {
      const chunk = byId.get(candidate.knowledgeChunkId!);
      return chunk && chunk.contentHash === candidate.contentHash ? [chunk] : [];
    });
    if (valid.length === 0) return [];
    return valid;
  }

  private rememberRerank(key: string, entry: RerankCacheEntry): void {
    this.rerankCache.set(key, entry);
    if (this.rerankCache.size <= 64) return;
    const oldest = this.rerankCache.keys().next().value;
    if (oldest) this.rerankCache.delete(oldest);
  }

  private recordRerankDiagnostic(diagnostic: RerankDiagnostic): void {
    this.deps.searchIndex?.recordRerankDiagnostic?.(diagnostic);
  }

  recordRouteValidation(
    retrievalRunId: string | undefined,
    startedAt: number,
    status: RetrievalStageSpan['status'],
    fallbackReason?: string,
  ): void {
    this.attribution.recordRouteValidation(retrievalRunId, startedAt, status, fallbackReason);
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

export function retrievalScope(origin: string, account: string | undefined): SparseRetrievalRequest['scope'] {
  return account
    ? { origin, account: { status: 'identified', id: account } }
    : { origin, account: { status: 'unavailable' } };
}

export function retrievalScopeKey(scope: SparseRetrievalRequest['scope']): string {
  return sha256(JSON.stringify(scope));
}

function providerRetryCount(provider: object): number {
  const value = (provider as { retryCount?: unknown }).retryCount;
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export type {
  RetrievalControllerDiagnostic,
  RetrievalStageName,
  RetrievalStageSpan,
  RetrievalEvidenceAttribution,
  RetrievalAttributionTrace,
} from './protocol.js';
export { sha256 } from './protocol.js';
