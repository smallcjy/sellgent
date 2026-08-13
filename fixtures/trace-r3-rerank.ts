/**
 * R3-3 rerank trace.
 *
 * Verifies the precision gate without sending corpus text to a remote service:
 * relevant memory is retained, a known negative is empty, a provider failure
 * is fail-empty, cached repeats avoid another call, and SQLite persists only
 * hashed/content-free stage diagnostics with bounded retention.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteMemoryStore } from '../src/harness/memory/storage/sqliteMemoryStore.js';
import { SqliteMemorySearchIndex } from '../src/harness/memory/storage/sqliteMemorySearchIndex.js';
import { MemoryService } from '../src/harness/memory/memoryService.js';
import type { RerankCandidate, RerankProvider } from '../src/runtime/llm/client.js';

const origin = 'https://admin.shopify.com';
const account = 'agent-dev-001';
const policy = { candidateLimit: 32, minScore: 0.6, maxResults: 4 };

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function scored(candidates: readonly RerankCandidate[], relevant: string): { unitId: string; score: number; rank: number }[] {
  return candidates
    .map((candidate) => ({ unitId: candidate.unitId, score: candidate.text.includes(relevant) ? 0.91 : 0.12 }))
    .sort((left, right) => right.score - left.score || left.unitId.localeCompare(right.unitId))
    .map((result, index) => ({ ...result, rank: index + 1 }));
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'sellgent-r3-rerank-'));
  const databasePath = join(root, 'memory.sqlite');
  try {
    const store = new SqliteMemoryStore(databasePath);
    const searchIndex = new SqliteMemorySearchIndex(databasePath, store);
    await store.remember({
      kind: 'working_strategy', origin, account,
      trigger: 'orion catalogue operation',
      text: 'Orion catalogue instructions: inspect the product list before proposing a change.',
    });
    await store.remember({
      kind: 'working_strategy', origin, account,
      trigger: 'employee PTO policy',
      text: 'Employee PTO policy is unrelated to this Shopify account.',
    });
    await store.remember({
      kind: 'working_strategy', origin, account,
      trigger: 'failure-only catalogue task',
      text: 'This memory must not be injected when reranking fails.',
    });

    let calls = 0;
    const reranker: RerankProvider = {
      contract: { provider: 'dashscope', model: 'trace-rerank-v1', version: '1' },
      async rerank(query, candidates) {
        calls++;
        assert(candidates.every((candidate) => !candidate.text.includes(account)), 'Reranker received account scope metadata.');
        if (query === 'employee PTO policy') {
          return candidates.map((candidate, index) => ({ unitId: candidate.unitId, score: 0.12, rank: index + 1 }));
        }
        return scored(candidates, 'Orion catalogue instructions');
      },
    };
    const service = new MemoryService({
      store,
      searchIndex,
      reranker,
      rerankPolicy: policy,
      account,
      pageContext: { currentUrl: async () => `${origin}/store/${account}/products` } as never,
      llm: {} as never,
    });

    const relevant = await service.recallForCurrentPage('orion catalogue operation');
    assert(relevant.includes('Orion catalogue instructions'), 'A directly relevant candidate was not injected after reranking.');
    await service.recallForCurrentPage('orion catalogue operation');
    assert(calls === 1, 'The same query and candidate set called the reranker more than once.');

    const negative = await service.recallForCurrentPage('employee PTO policy');
    assert(negative === '', 'A below-threshold negative query injected a memory.');

    const failingReranker: RerankProvider = {
      contract: { provider: 'dashscope', model: 'trace-rerank-failure', version: '1' },
      async rerank() {
        throw new Error('simulated provider failure');
      },
    };
    const failingService = new MemoryService({
      store,
      searchIndex,
      reranker: failingReranker,
      rerankPolicy: policy,
      account,
      pageContext: { currentUrl: async () => `${origin}/store/${account}/products` } as never,
      llm: {} as never,
    });
    const unavailable = await failingService.recallForCurrentPage('failure-only catalogue task');
    assert(unavailable === '', 'A failed reranker did not fail empty.');

    const unscopedService = new MemoryService({
      store,
      searchIndex,
      reranker,
      rerankPolicy: policy,
      pageContext: { currentUrl: async () => `${origin}/store/${account}/products` } as never,
      llm: {} as never,
    });
    assert(await unscopedService.recallForCurrentPage('orion catalogue operation') === '', 'Account-scoped memory crossed an unavailable account boundary.');

    const db = new DatabaseSync(databasePath);
    const statuses = db.prepare('SELECT status, cache_hit, query_hash FROM retrieval_diagnostic_runs ORDER BY id').all();
    const decisions = db.prepare('SELECT decision, reason FROM retrieval_candidate_diagnostics').all();
    assert(statuses.some((row) => row.status === 'selected' && row.cache_hit === 1), 'A cached selected diagnostic was not stored.');
    assert(statuses.some((row) => row.status === 'empty'), 'An explicit empty diagnostic was not stored.');
    assert(statuses.some((row) => row.status === 'reranker_unavailable'), 'A reranker-unavailable diagnostic was not stored.');
    assert(decisions.some((row) => row.reason === 'below_relevance_threshold'), 'Below-threshold rejection was not diagnosable.');
    assert(decisions.some((row) => row.reason === 'reranker_unavailable'), 'Provider failure rejection was not diagnosable.');
    assert(statuses.every((row) => typeof row.query_hash === 'string' && row.query_hash.length === 64), 'Raw query text entered the diagnostic run table.');
    db.close();

    for (let index = 0; index < 501; index++) {
      searchIndex.recordRerankDiagnostic({
        queryHash: `retention-${index}`,
        provider: 'trace', model: 'trace', version: '1', policyHash: 'trace',
        status: 'empty', lexicalCount: 0, denseCount: 0, fusedCount: 0,
        candidateCount: 0, rerankedCount: 0, selectedCount: 0,
        retrievalDurationMs: 0, rerankDurationMs: 0, durationMs: 0, cacheHit: false, candidates: [],
      });
    }
    const retained = new DatabaseSync(databasePath);
    const count = retained.prepare('SELECT count(*) AS count FROM retrieval_diagnostic_runs').get() as { count: number };
    retained.close();
    assert(count.count === 500, 'Rerank diagnostic retention was not bounded to 500 runs.');

    console.log(JSON.stringify({ relevantSelected: true, negativeEmpty: true, providerFailEmpty: true, cachedCalls: calls, diagnosticsBounded: count.count }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
