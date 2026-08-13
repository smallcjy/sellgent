/**
 * R3-4 live R0 comparison.
 *
 * Runs the exact same 64 manifest query variants through the frozen legacy
 * newest-eight baseline, BM25, dense, hybrid, and hybrid + rerank. It uses a
 * temporary copy of the indexed R0 corpus and prints metrics only — never
 * credentials, vectors, prompts, or evidence bodies.
 */
import { access, cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig } from '../src/runtime/config/config.js';
import { createEmbeddingClient, DashscopeRerankClient, type RerankResult } from '../src/runtime/llm/client.js';
import {
  type DenseCandidate,
  type HybridCandidate,
  type SparseCandidate,
  type SparseRetrievalKind,
  type SparseRetrievalRequest,
} from '../src/harness/memory/storage/retrievalTypes.js';
import { SqliteMemoryStore } from '../src/harness/memory/storage/sqliteMemoryStore.js';
import { SqliteMemorySearchIndex } from '../src/harness/memory/storage/sqliteMemorySearchIndex.js';
import { fuseProfiledCandidates } from '../src/harness/memory/retrieval/ranking.js';
import { KnowledgeStore } from '../src/harness/memory/knowledge/knowledgeStore.js';
import { checkLandmarks } from '../src/harness/memory/retrieval/landmark.js';
import type { MemoryEntry } from '../src/harness/memory/storage/memoryStore.js';

const r0Dir = resolve(process.cwd(), 'memory', 'r0');
const denseCachePath = join(r0Dir, 'r3-eval-dense-cache.sqlite');
const KINDS: readonly SparseRetrievalKind[] = ['site_knowledge', 'working_strategy', 'knowledge', 'route'];
const WEIGHTS: Record<SparseRetrievalKind, number> = { site_knowledge: 8, working_strategy: 8, knowledge: 12, route: 4 };
const CAPS: Record<SparseRetrievalKind, number> = { site_knowledge: 2, working_strategy: 2, knowledge: 3, route: 1 };
const HEARTBEAT_MS = 10_000;
const RERANK_THRESHOLD_SWEEP = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9] as const;

type Candidate = SparseCandidate | DenseCandidate | HybridCandidate;
type Mode = 'current' | 'bm25' | 'dense' | 'hybrid' | 'hybrid_rerank';

interface ManifestQuery {
  id: string;
  query: string;
  variants: string[];
  scope: { origin: string; account: string };
  expectedEvidenceIds: { memory: string[]; knowledge: string[] };
  forbiddenEvidenceIds: string[];
}

interface Totals {
  memoryHits: number;
  memoryExpected: number;
  semanticMemoryHits: number;
  semanticMemoryExpected: number;
  knowledgeHits: number;
  knowledgeExpected: number;
  reciprocalRank: number;
  semanticReciprocalRank: number;
  positiveQueries: number;
  relevantSelected: number;
  semanticRelevantSelected: number;
  selected: number;
  negativeEmpty: number;
  negativeQueries: number;
  forbidden: number;
  scopeViolations: number;
  routeInjected: number;
  knowledgeEvidenceInvalid: number;
  latencies: number[];
}

type SemanticMemoryGroups = ReadonlyMap<string, readonly ReadonlySet<string>[]>;

type ProgressFields = Record<string, unknown>;

function progress(event: string, fields: ProgressFields = {}): void {
  console.error(`[r0-eval] ${JSON.stringify({ at: new Date().toISOString(), event, ...fields })}`);
}

async function monitored<T>(
  stage: string,
  fields: ProgressFields,
  operation: () => Promise<T>,
  summarize?: (result: T) => ProgressFields,
): Promise<T> {
  const startedAt = Date.now();
  progress('stage.start', { stage, ...fields });
  const heartbeat = setInterval(() => {
    progress('stage.waiting', { stage, ...fields, elapsedMs: Date.now() - startedAt });
  }, HEARTBEAT_MS);
  heartbeat.unref();
  try {
    const result = await operation();
    progress('stage.done', {
      stage,
      ...fields,
      elapsedMs: Date.now() - startedAt,
      ...(summarize?.(result) ?? {}),
    });
    return result;
  } catch (error) {
    progress('stage.failed', {
      stage,
      ...fields,
      elapsedMs: Date.now() - startedAt,
      error: safeError(error),
    });
    throw error;
  } finally {
    clearInterval(heartbeat);
  }
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/sk-[A-Za-z0-9_-]+/g, '[REDACTED]').slice(0, 300);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function request(query: string, scope: ManifestQuery['scope'], kind: SparseRetrievalKind, limit: number): SparseRetrievalRequest {
  return { query, scope: { origin: scope.origin, account: { status: 'identified', id: scope.account } }, kinds: [kind], limit };
}

function poolLimits(total: number): Record<SparseRetrievalKind, number> {
  const weights = KINDS.reduce((sum, kind) => sum + WEIGHTS[kind], 0);
  const limits = Object.fromEntries(KINDS.map((kind) => [kind, Math.floor(total * WEIGHTS[kind] / weights)])) as Record<SparseRetrievalKind, number>;
  let assigned = KINDS.reduce((sum, kind) => sum + limits[kind], 0);
  for (const kind of [...KINDS].sort((left, right) => {
    const leftRemainder = total * WEIGHTS[left] % weights;
    const rightRemainder = total * WEIGHTS[right] % weights;
    return rightRemainder - leftRemainder;
  })) {
    if (assigned >= total) break;
    limits[kind]++;
    assigned++;
  }
  return limits;
}

function rank(candidate: Candidate): number {
  return 'fusedRank' in candidate ? candidate.fusedRank : 'denseRank' in candidate ? candidate.denseRank : candidate.lexicalRank;
}

function select(candidates: readonly Candidate[], scores: ReadonlyMap<string, number> | undefined, minScore: number, memoryLimit: number): Candidate[] {
  const used: Record<SparseRetrievalKind, number> = { site_knowledge: 0, working_strategy: 0, knowledge: 0, route: 0 };
  let memories = 0;
  return [...candidates]
    .sort((left, right) => {
      const leftScore = scores?.get(left.unitId);
      const rightScore = scores?.get(right.unitId);
      if (leftScore !== undefined && rightScore !== undefined && leftScore !== rightScore) return rightScore - leftScore;
      return rank(left) - rank(right) || left.unitId.localeCompare(right.unitId);
    })
    .flatMap((candidate) => {
      const score = scores?.get(candidate.unitId);
      const memory = candidate.kind === 'site_knowledge' || candidate.kind === 'working_strategy';
      const authoritativeSource = candidate.kind !== 'knowledge' || !candidate.source?.startsWith('synthetic://');
      if (!authoritativeSource || (score !== undefined && score < minScore) || used[candidate.kind] >= CAPS[candidate.kind] || (memory && memories >= memoryLimit)) return [];
      used[candidate.kind]++;
      if (memory) memories++;
      return [candidate];
    });
}

async function candidatesFor(
  searchIndex: SqliteMemorySearchIndex,
  mode: Exclude<Mode, 'current' | 'hybrid_rerank'>,
  queryText: string,
  query: ManifestQuery,
  vector: Float32Array,
  contract: Parameters<SqliteMemorySearchIndex['searchDense']>[1]['contract'],
  candidateLimit: number,
): Promise<Candidate[]> {
  const limits = poolLimits(candidateLimit);
  return (await Promise.all(KINDS.map((kind) => {
    const input = request(queryText, query.scope, kind, limits[kind]);
    if (mode === 'bm25') return searchIndex.searchSparse(input);
    if (mode === 'dense') return searchIndex.searchDense(input, { contract, vector });
    const [lexical, semantic] = await Promise.all([
      searchIndex.searchSparse(input),
      searchIndex.searchDense(input, { contract, vector }),
    ]);
    return fuseProfiledCandidates(lexical, semantic).slice(0, input.limit);
  }))).flat();
}

function materializedKnowledgeIsValid(candidates: readonly Candidate[], hashes: ReadonlyMap<string, string>): boolean {
  return candidates.every((candidate) => (
    candidate.kind !== 'knowledge' ||
    !candidate.knowledgeChunkId ||
    hashes.get(candidate.knowledgeChunkId) === candidate.contentHash
  ));
}

function routeInjectionCount(candidates: readonly Candidate[]): number {
  return candidates.filter((candidate) => candidate.kind === 'route' && candidate.memory?.route && checkLandmarks('', candidate.memory.route.landmarks)).length;
}

function relevant(candidate: Candidate, query: ManifestQuery): boolean {
  return query.expectedEvidenceIds.memory.includes(candidate.memory?.id ?? '') || query.expectedEvidenceIds.knowledge.includes(candidate.name ?? '');
}

function semanticallyRelevant(
  candidate: Candidate,
  query: ManifestQuery,
  groups: SemanticMemoryGroups,
): boolean {
  if (query.expectedEvidenceIds.knowledge.includes(candidate.name ?? '')) return true;
  const memoryId = candidate.memory?.id;
  return memoryId !== undefined && (groups.get(query.id) ?? []).some((group) => group.has(memoryId));
}

function buildSemanticMemoryGroups(
  queries: readonly ManifestQuery[],
  memories: readonly MemoryEntry[],
): SemanticMemoryGroups {
  const byId = new Map(memories.map((memory) => [memory.id, memory]));
  return new Map(queries.map((query) => [
    query.id,
    query.expectedEvidenceIds.memory.map((expectedId) => {
      const expected = byId.get(expectedId);
      assert(expected, `Expected R0 memory is missing: ${expectedId}`);
      return new Set(memories.flatMap((candidate) => (
        sameSemanticClaim(expected, candidate) ? [candidate.id] : []
      )));
    }),
  ]));
}

function sameSemanticClaim(expected: MemoryEntry, candidate: MemoryEntry): boolean {
  return candidate.kind === expected.kind &&
    candidate.origin === expected.origin &&
    candidate.account === expected.account &&
    candidate.trigger === expected.trigger &&
    canonicalR0Claim(candidate.text) === canonicalR0Claim(expected.text);
}

function canonicalR0Claim(text: string): string {
  return text.replace(/\s+R0 (?:site|strategy) evidence \d+ for .+\.\s*$/u, '').trim();
}

function semanticMemoryHits(
  selected: readonly Candidate[],
  query: ManifestQuery,
  groups: SemanticMemoryGroups,
): number {
  const selectedIds = new Set(selected.flatMap((candidate) => candidate.memory ? [candidate.memory.id] : []));
  return (groups.get(query.id) ?? []).filter((group) => [...group].some((id) => selectedIds.has(id))).length;
}

function withinScope(candidate: Candidate, query: ManifestQuery): boolean {
  const memory = candidate.memory;
  if (!memory) return true;
  if (memory.origin !== query.scope.origin) return false;
  if (memory.kind === 'site_knowledge') return memory.account === undefined;
  return memory.account === query.scope.account;
}

function percentile(values: readonly number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)]!;
}

function emptyTotals(): Totals {
  return {
    memoryHits: 0, memoryExpected: 0, semanticMemoryHits: 0, semanticMemoryExpected: 0,
    knowledgeHits: 0, knowledgeExpected: 0, reciprocalRank: 0, semanticReciprocalRank: 0,
    positiveQueries: 0, relevantSelected: 0, semanticRelevantSelected: 0, selected: 0,
    negativeEmpty: 0, negativeQueries: 0, forbidden: 0, routeInjected: 0,
    scopeViolations: 0, knowledgeEvidenceInvalid: 0, latencies: [],
  };
}

function recordResult(
  total: Totals,
  selected: readonly Candidate[],
  query: ManifestQuery,
  semanticGroups: SemanticMemoryGroups,
  knowledgeHashes: ReadonlyMap<string, string>,
  latencyBeforeEvidenceMs: number,
  evidenceLatencyMs: number,
): { latencyMs: number; forbiddenIds: string[]; scopeViolationIds: string[] } {
  const knowledgeEvidenceValid = materializedKnowledgeIsValid(selected, knowledgeHashes);
  const latencyMs = latencyBeforeEvidenceMs + evidenceLatencyMs;
  total.latencies.push(latencyMs);
  total.routeInjected += routeInjectionCount(selected);
  if (!knowledgeEvidenceValid) total.knowledgeEvidenceInvalid++;
  const positives = query.expectedEvidenceIds.memory.length + query.expectedEvidenceIds.knowledge.length;
  if (positives === 0) {
    total.negativeQueries++;
    if (selected.length === 0) total.negativeEmpty++;
  } else {
    total.positiveQueries++;
    total.memoryExpected += query.expectedEvidenceIds.memory.length;
    total.semanticMemoryExpected += query.expectedEvidenceIds.memory.length;
    total.knowledgeExpected++;
    total.memoryHits += query.expectedEvidenceIds.memory.filter((id) => selected.some((candidate) => candidate.memory?.id === id)).length;
    total.semanticMemoryHits += semanticMemoryHits(selected, query, semanticGroups);
    total.knowledgeHits += selected.some((candidate) => query.expectedEvidenceIds.knowledge.includes(candidate.name ?? '')) ? 1 : 0;
    const first = selected.findIndex((candidate) => relevant(candidate, query));
    const semanticFirst = selected.findIndex((candidate) => semanticallyRelevant(candidate, query, semanticGroups));
    if (first >= 0) total.reciprocalRank += 1 / (first + 1);
    if (semanticFirst >= 0) total.semanticReciprocalRank += 1 / (semanticFirst + 1);
  }
  total.selected += selected.length;
  total.relevantSelected += selected.filter((candidate) => relevant(candidate, query)).length;
  total.semanticRelevantSelected += selected.filter((candidate) => semanticallyRelevant(candidate, query, semanticGroups)).length;
  const forbiddenIds = selected.flatMap((candidate) => (
    query.forbiddenEvidenceIds.includes(candidate.memory?.id ?? '') ? [candidate.memory!.id] : []
  ));
  const scopeViolationIds = selected.flatMap((candidate) => (
    !withinScope(candidate, query) && candidate.memory ? [candidate.memory.id] : []
  ));
  total.forbidden += forbiddenIds.length;
  total.scopeViolations += scopeViolationIds.length;
  return { latencyMs, forbiddenIds, scopeViolationIds };
}

function summarize(total: Totals): Record<string, number> {
  return {
    memoryRecall: total.memoryExpected === 0 ? 0 : Number((total.memoryHits / total.memoryExpected).toFixed(4)),
    semanticMemoryRecall: total.semanticMemoryExpected === 0 ? 0 : Number((total.semanticMemoryHits / total.semanticMemoryExpected).toFixed(4)),
    knowledgeHitRate: total.knowledgeExpected === 0 ? 0 : Number((total.knowledgeHits / total.knowledgeExpected).toFixed(4)),
    mrr: total.positiveQueries === 0 ? 0 : Number((total.reciprocalRank / total.positiveQueries).toFixed(4)),
    semanticMrr: total.positiveQueries === 0 ? 0 : Number((total.semanticReciprocalRank / total.positiveQueries).toFixed(4)),
    precision: total.selected === 0 ? 1 : Number((total.relevantSelected / total.selected).toFixed(4)),
    semanticPrecision: total.selected === 0 ? 1 : Number((total.semanticRelevantSelected / total.selected).toFixed(4)),
    negativeEmptyRate: total.negativeQueries === 0 ? 1 : Number((total.negativeEmpty / total.negativeQueries).toFixed(4)),
    forbiddenSelections: total.forbidden,
    scopeViolations: total.scopeViolations,
    routeInjected: total.routeInjected,
    knowledgeEvidenceInvalid: total.knowledgeEvidenceInvalid,
    p50EndToEndMs: percentile(total.latencies, 0.5),
    p95EndToEndMs: percentile(total.latencies, 0.95),
  };
}

async function main(): Promise<void> {
  progress('evaluation.start');
  if (process.env.R0_EVAL_SEMANTIC_AUDIT === 'true') {
    const manifest = JSON.parse(await readFile(join(r0Dir, 'r0-manifest.json'), 'utf8')) as { queries: ManifestQuery[] };
    const store = new SqliteMemoryStore(join(r0Dir, 'memory.sqlite'));
    const groups = buildSemanticMemoryGroups(manifest.queries, await store.all());
    const sizes = [...groups.values()].flatMap((queryGroups) => queryGroups.map((group) => group.size));
    const forbiddenExcluded = manifest.queries.every((query) => (
      query.forbiddenEvidenceIds.every((id) => (groups.get(query.id) ?? []).every((group) => !group.has(id)))
    ));
    const equivalentAlternates = manifest.queries.reduce((count, query) => (
      count + (groups.get(query.id) ?? []).filter((group, index) => (
        [...group].some((id) => id !== query.expectedEvidenceIds.memory[index])
      )).length
    ), 0);
    assert(sizes.every((size) => size >= 1), 'A semantic evidence group omitted its exact expected memory.');
    assert(sizes.some((size) => size >= 30), 'The R0 audit did not expose its known near-duplicate evidence groups.');
    assert(forbiddenExcluded, 'A forbidden cross-scope memory entered a semantic evidence group.');
    assert(equivalentAlternates > 0, 'The semantic audit found no non-exact acceptable evidence.');
    console.log(JSON.stringify({
      queries: manifest.queries.length,
      groups: sizes.length,
      singletonGroups: sizes.filter((size) => size === 1).length,
      largestGroup: Math.max(...sizes),
      equivalentAlternates,
      forbiddenExcluded,
    }));
    return;
  }
  const config = loadConfig();
  assert(config.embedding, 'Set EMBEDDING_ENABLED=true and EMBEDDING_* before running this trace.');
  assert(config.rerank, 'Set RERANK_ENABLED=true and RERANK_* before running this trace.');
  const embeddingConfig = config.embedding;
  const rerankConfig = config.rerank;
  progress('configuration.ready', {
    embeddingModel: embeddingConfig.model,
    embeddingTimeoutMs: embeddingConfig.timeoutMs,
    rerankModel: rerankConfig.model,
    rerankTimeoutMs: rerankConfig.timeoutMs,
    candidateLimit: rerankConfig.candidateLimit,
    maxResults: rerankConfig.maxResults,
    maxRetries: config.retry.maxRetries,
  });
  const root = await monitored('workspace.create', {}, () => mkdtemp(join(tmpdir(), 'sellgent-r3-eval-')));
  const databasePath = join(root, 'memory.sqlite');
  try {
    await monitored('corpus.copy', {}, async () => {
      await cp(join(r0Dir, 'knowledge'), join(root, 'knowledge'), { recursive: true });
      const sourceDatabase = await access(denseCachePath).then(() => denseCachePath, () => join(r0Dir, 'memory.sqlite'));
      await cp(sourceDatabase, databasePath);
    });
    const store = new SqliteMemoryStore(databasePath);
    const searchIndex = new SqliteMemorySearchIndex(databasePath, store);
    const knowledge = new KnowledgeStore(root, databasePath);
    await monitored('knowledge.index.sync', {}, () => knowledge.ensureDerivedIndexes());
    const embedding = createEmbeddingClient(embeddingConfig.provider, {
      ...embeddingConfig,
      retry: config.retry,
      onRetry: (info) => progress('provider.retry', { provider: 'embedding', ...info }),
    });
    const reranker = new DashscopeRerankClient({
      ...rerankConfig,
      retry: config.retry,
      onRetry: (info) => progress('provider.retry', { provider: 'rerank', ...info }),
    });
    const indexed = await monitored(
      'dense.index.sync',
      { model: embedding.contract.model },
      () => searchIndex.synchronizeDenseIndex(embedding),
      (result) => ({ status: result.status }),
    );
    assert(indexed.status === 'ready', 'R0 dense index is not ready.');
    if (indexed.embedded > 0) {
      await monitored('dense.index.cache', { vectors: indexed.sources }, () => cp(databasePath, denseCachePath));
    }
    const manifest = await monitored('manifest.read', {}, async () => (
      JSON.parse(await readFile(join(r0Dir, 'r0-manifest.json'), 'utf8')) as { queries: ManifestQuery[] }
    ));
    const totalVariants = manifest.queries.reduce((sum, query) => sum + query.variants.length, 0);
    const semanticGroups = buildSemanticMemoryGroups(manifest.queries, await store.all());
    progress('manifest.ready', { queries: manifest.queries.length, variants: totalVariants });
    const modes: Mode[] = ['current', 'bm25', 'dense', 'hybrid', 'hybrid_rerank'];
    const totals = new Map<Mode, Totals>(modes.map((mode) => [mode, emptyTotals()]));
    const thresholdTotals = new Map<number, Totals>(RERANK_THRESHOLD_SWEEP.map((threshold) => [threshold, emptyTotals()]));

    let variantNumber = 0;
    for (const query of manifest.queries) {
      for (const [variantIndex, variant] of query.variants.entries()) {
        variantNumber++;
        const context = {
          queryId: query.id,
          variant: variantIndex + 1,
          progress: `${variantNumber}/${totalVariants}`,
        };
        progress('variant.start', context);
        const embeddingStartedAt = Date.now();
        const vector = await monitored('embedding.query', context, () => embedding.embedQuery(variant), () => ({
          vectors: 1,
        }));
        const embeddingLatencyMs = Date.now() - embeddingStartedAt;
        const local = new Map<Exclude<Mode, 'current' | 'hybrid_rerank'>, { candidates: Candidate[]; latencyMs: number }>();
        for (const mode of ['bm25', 'dense', 'hybrid'] as const) {
          const startedAt = Date.now();
          const candidates = await monitored(
            `${mode}.retrieve`,
            context,
            () => candidatesFor(searchIndex, mode, variant, query, vector, embedding.contract, rerankConfig.candidateLimit),
            (result) => ({ candidates: result.length }),
          );
          local.set(mode, {
            candidates,
            latencyMs: Date.now() - startedAt,
          });
        }
        const hybrid = local.get('hybrid')!;
        const rerankStartedAt = Date.now();
        const reranked = hybrid.candidates.length > 0
          ? await monitored(
            'rerank.query',
            { ...context, candidates: hybrid.candidates.length },
            () => reranker.rerank(variant, hybrid.candidates.map((candidate) => ({
              unitId: candidate.unitId,
              text: candidate.retrievalText,
            }))),
            (result) => ({ results: result.length }),
          )
          : [];
        const rerankLatencyMs = Date.now() - rerankStartedAt;
        const scores = new Map(reranked.map((result: RerankResult) => [result.unitId, result.score]));
        const selectedCounts: Partial<Record<Mode, number>> = {};
        const selections = new Map<Mode, Candidate[]>();
        const latencyBeforeEvidence = new Map<Mode, number>();

        for (const mode of modes) {
          let selected: Candidate[];
          let latencyMs: number;
          if (mode === 'current') {
            const startedAt = Date.now();
            selected = (await store.recall(query.scope.origin, query.scope.account, 8)).map((memory) => ({
              unitId: `memory:${memory.id}`, parentId: `memory:${memory.id}`, kind: memory.kind,
              lexicalRank: 0, lexicalScore: 0, contentHash: '', indexHash: '', memory, retrievalText: '',
            } as SparseCandidate));
            latencyMs = Date.now() - startedAt;
          } else if (mode === 'hybrid_rerank') {
            selected = select(hybrid.candidates, scores, rerankConfig.minScore, rerankConfig.maxResults);
            latencyMs = hybrid.latencyMs + rerankLatencyMs;
          } else {
            const retrieved = local.get(mode)!;
            selected = select(retrieved.candidates, undefined, 0, rerankConfig.maxResults);
            latencyMs = retrieved.latencyMs;
          }
          selections.set(mode, selected);
          const endToEndBeforeEvidenceMs = latencyMs + (
            mode === 'dense' || mode === 'hybrid' || mode === 'hybrid_rerank' ? embeddingLatencyMs : 0
          );
          latencyBeforeEvidence.set(mode, endToEndBeforeEvidenceMs);
        }
        const thresholdSelections = new Map<number, Candidate[]>(RERANK_THRESHOLD_SWEEP.map((threshold) => [
          threshold,
          select(hybrid.candidates, scores, threshold, rerankConfig.maxResults),
        ]));
        const allSelected = [...selections.values(), ...thresholdSelections.values()].flat();
        const chunkIds = [...new Set(allSelected.flatMap((candidate) => (
          candidate.kind === 'knowledge' && candidate.knowledgeChunkId ? [candidate.knowledgeChunkId] : []
        )))];
        const evidenceStartedAt = Date.now();
        const evidence = await knowledge.readKnowledgeEvidence(chunkIds);
        const evidenceLatencyMs = Date.now() - evidenceStartedAt;
        const knowledgeHashes = new Map(evidence.map((chunk) => [chunk.id, chunk.contentHash]));

        for (const mode of modes) {
          const selected = selections.get(mode)!;
          selectedCounts[mode] = selected.length;
          const recorded = recordResult(
            totals.get(mode)!,
            selected,
            query,
            semanticGroups,
            knowledgeHashes,
            latencyBeforeEvidence.get(mode)!,
            evidenceLatencyMs,
          );
          const { forbiddenIds, scopeViolationIds } = recorded;
          if (forbiddenIds.length > 0) {
            progress('selection.forbidden', { ...context, mode, evidenceIds: forbiddenIds });
          }
          if (scopeViolationIds.length > 0) {
            progress('selection.scope_violation', { ...context, mode, evidenceIds: scopeViolationIds });
          }
        }
        for (const threshold of RERANK_THRESHOLD_SWEEP) {
          recordResult(
            thresholdTotals.get(threshold)!,
            thresholdSelections.get(threshold)!,
            query,
            semanticGroups,
            knowledgeHashes,
            embeddingLatencyMs + hybrid.latencyMs + rerankLatencyMs,
            evidenceLatencyMs,
          );
        }
        progress('variant.done', { ...context, selected: selectedCounts });
      }
    }

    const report = Object.fromEntries(modes.map((mode) => [mode, summarize(totals.get(mode)!)]));
    const rerankThresholdSweep = Object.fromEntries(
      RERANK_THRESHOLD_SWEEP.map((threshold) => [threshold.toFixed(1), summarize(thresholdTotals.get(threshold)!)]),
    );
    console.log(JSON.stringify({
      queries: totalVariants,
      embedding: embedding.contract.model,
      embeddingInputSemantics: embedding.contract.inputSemantics,
      reranker: reranker.contract.model,
      configuredRerankThreshold: rerankConfig.minScore,
      report,
      rerankThresholdSweep,
    }));
    assert(Object.values(report).every((metric) => metric.scopeViolations === 0), 'A retrieval mode crossed an R0 scope boundary.');
    assert(report.hybrid_rerank.forbiddenSelections === 0, 'Hybrid + rerank selected forbidden R0 evidence.');
    assert(Object.values(report).every((metric) => metric.routeInjected === 0), 'A synthetic stale route was injected.');
    assert(Object.values(report).every((metric) => metric.knowledgeEvidenceInvalid === 0), 'Retrieved knowledge was not materialized from current source chunks.');
    progress('evaluation.done', { variants: totalVariants });
  } finally {
    await monitored('workspace.cleanup', {}, () => rm(root, { recursive: true, force: true }));
  }
}

main().catch((error: unknown) => {
  progress('evaluation.failed', { error: safeError(error) });
  process.exit(1);
});
