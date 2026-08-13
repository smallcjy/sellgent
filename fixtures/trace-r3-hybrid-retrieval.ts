/**
 * R3-2 hybrid retrieval trace.
 *
 * Exercises the R0-scale corpus with a deterministic embedding adapter: dense
 * semantic-only recall, RRF fusion, account isolation, vector damage repair,
 * contract mismatch, restart stability, and lexical fallback after a provider
 * failure. No text leaves the local process.
 */
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  type DenseEmbeddingContract,
  type DenseEmbeddingProvider,
  type DenseQuery,
  type SparseRetrievalRequest,
} from '../src/harness/memory/storage/retrievalTypes.js';
import { migrateJsonlMemoryStore } from '../src/harness/memory/storage/migration.js';
import { SqliteMemoryStore } from '../src/harness/memory/storage/sqliteMemoryStore.js';
import { SqliteMemorySearchIndex } from '../src/harness/memory/storage/sqliteMemorySearchIndex.js';
import { MemoryService } from '../src/harness/memory/memoryService.js';
import { KnowledgeStore } from '../src/harness/memory/knowledge/knowledgeStore.js';
import { fuseProfiledCandidates } from '../src/harness/memory/retrieval/ranking.js';

const r0Dir = resolve(process.cwd(), 'memory', 'r0');
const scope = { origin: 'https://admin.shopify.com', account: 'agent-dev-001' };

const contract: DenseEmbeddingContract = {
  provider: 'trace',
  model: 'deterministic-semantic-v1',
  version: '1',
  dimensions: 3,
  inputSemantics: 'query-document-v1',
  normalization: 'l2',
  encoding: 'float32-le-v1',
};

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function request(query: string, account = true): SparseRetrievalRequest {
  return {
    query,
    scope: account
      ? { origin: scope.origin, account: { status: 'identified', id: scope.account } }
      : { origin: scope.origin, account: { status: 'unavailable' } },
    kinds: ['working_strategy'],
    limit: 10,
  };
}

function query(vector: readonly number[], activeContract = contract): DenseQuery {
  return { contract: activeContract, vector: new Float32Array(vector) };
}

async function hybrid(
  searchIndex: SqliteMemorySearchIndex,
  input: SparseRetrievalRequest,
  dense: DenseQuery,
) {
  const [lexical, semantic] = await Promise.all([
    searchIndex.searchSparse(input),
    searchIndex.searchDense(input, dense),
  ]);
  return fuseProfiledCandidates(lexical, semantic).slice(0, input.limit);
}

const provider: DenseEmbeddingProvider = {
  contract,
  async embedDocuments(texts) {
    return texts.map((text) => {
      if (text.includes('meridian velvet operation')) return new Float32Array([0, 0, 10]);
      if (text.includes('cobalt lexical bridge')) return new Float32Array([10, 0, 0]);
      if (text.includes('cobalt lexical decoy')) return new Float32Array([0, 10, 0]);
      return new Float32Array([0, 10, 0]);
    });
  },
  async embedQuery(text) {
    if (text === 'zephyr semantic query') return new Float32Array([0, 0, 10]);
    if (text.includes('cobalt lexical')) return new Float32Array([10, 0, 0]);
    return new Float32Array([0, 10, 0]);
  },
};

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'sellgent-r3-hybrid-'));
  const databasePath = join(root, 'memory.sqlite');
  try {
    await cp(join(r0Dir, 'knowledge'), join(root, 'knowledge'), { recursive: true });
    const store = new SqliteMemoryStore(databasePath);
    const searchIndex = new SqliteMemorySearchIndex(databasePath, store);
    await migrateJsonlMemoryStore(join(r0Dir, 'memories.jsonl'), store);
    const knowledge = new KnowledgeStore(root, databasePath);
    await knowledge.ensureDerivedIndexes();

    await store.remember({
      kind: 'working_strategy',
      origin: scope.origin,
      account: scope.account,
      trigger: 'meridian velvet operation',
      text: 'Classify the customer-facing catalogue task before taking action.',
    });
    await store.remember({
      kind: 'working_strategy',
      origin: scope.origin,
      account: scope.account,
      trigger: 'cobalt lexical bridge',
      text: 'Keep the two retrieval signals aligned for this operation.',
    });
    await store.remember({
      kind: 'working_strategy',
      origin: scope.origin,
      account: scope.account,
      trigger: 'cobalt lexical decoy',
      text: 'This exact-keyword note is intentionally semantically unrelated.',
    });
    const entries = await store.all();
    const semantic = entries.find((entry) => entry.trigger === 'meridian velvet operation');
    const bridge = entries.find((entry) => entry.trigger === 'cobalt lexical bridge');
    assert(semantic && bridge, 'The hybrid trace fixtures were not stored.');

    const indexed = await searchIndex.synchronizeDenseIndex(provider);
    assert(indexed.status === 'ready' && indexed.sources >= 3_000, 'Dense index did not cover the R0 corpus.');

    const semanticOnly = await hybrid(searchIndex, request('zephyr semantic query'), query([0, 0, 4]));
    const semanticCandidate = semanticOnly.find((candidate) => candidate.unitId === `memory:${semantic.id}`);
    assert(
      semanticCandidate?.denseRank === 1 && semanticCandidate.lexicalRank === undefined,
      'A dense-only semantic candidate was not retrieved without a lexical match.',
    );

    const service = new MemoryService({
      store,
      searchIndex,
      embedding: provider,
      account: scope.account,
      pageContext: {
        currentUrl: async () => `${scope.origin}/store/${scope.account}/products`,
      } as never,
      llm: {} as never,
    });
    await service.recallForCurrentPage('zephyr semantic query');
    const renderedSemantic = await service.recallForCurrentPage('zephyr semantic query');
    assert(
      renderedSemantic.includes('Classify the customer-facing catalogue task'),
      'MemoryService did not use the ready hybrid retriever for a semantic-only memory.',
    );

    const fused = await hybrid(searchIndex, request('cobalt lexical'), query([5, 0, 0]));
    const bridgeCandidate = fused.find((candidate) => candidate.unitId === `memory:${bridge.id}`);
    assert(
      bridgeCandidate?.fusedRank === 1 && bridgeCandidate.lexicalRank !== undefined && bridgeCandidate.denseRank === 1,
      'RRF did not preserve the candidate supported by both retrieval channels.',
    );

    const boundedRequest = { ...request('cobalt lexical'), limit: 2 };
    const boundedLexical = await searchIndex.searchSparse(boundedRequest);
    const boundedDense = await searchIndex.searchDense(boundedRequest, query([0, 0, 4]));
    const preFusionUnion = new Set([...boundedLexical, ...boundedDense].map((candidate) => candidate.unitId));
    assert(preFusionUnion.size > boundedRequest.limit, 'The trace did not create an oversized pre-fusion union.');
    const boundedHybrid = await hybrid(searchIndex, boundedRequest, query([0, 0, 4]));
    assert(boundedHybrid.length === boundedRequest.limit, 'RRF output exceeded the final candidate limit.');

    const noAccount = await hybrid(searchIndex, request('zephyr semantic query', false), query([0, 0, 4]));
    assert(noAccount.length === 0, 'Dense retrieval leaked an account-scoped strategy without an identified account.');

    const mismatchContract: DenseEmbeddingContract = { ...contract, dimensions: 2 };
    const mismatched = await hybrid(searchIndex, request('zephyr semantic query'), query([1, 0], mismatchContract));
    assert(mismatched.length === 0, 'A vector from an incompatible model contract entered dense retrieval.');

    const db = new DatabaseSync(databasePath);
    db.prepare('DELETE FROM retrieval_embeddings WHERE unit_id = ?').run(`memory:${semantic.id}`);
    db.close();
    const damaged = await hybrid(searchIndex, request('zephyr semantic query'), query([0, 0, 4]));
    assert(damaged.length === 0, 'A partial dense index was used after vector damage.');

    const repaired = await searchIndex.synchronizeDenseIndex(provider);
    assert(repaired.status === 'ready' && repaired.embedded === 1, 'Dense vector repair did not resume from the missing unit.');
    const afterRepair = await hybrid(searchIndex, request('zephyr semantic query'), query([0, 0, 4]));
    assert(afterRepair[0]?.unitId === `memory:${semantic.id}`, 'Dense repair changed the semantic top result.');

    const corruptDb = new DatabaseSync(databasePath);
    corruptDb.prepare('UPDATE retrieval_embeddings SET vector = ? WHERE unit_id = ?').run(new Uint8Array(12), `memory:${semantic.id}`);
    corruptDb.close();
    const corrupt = await hybrid(searchIndex, request('zephyr semantic query'), query([0, 0, 4]));
    assert(corrupt.length === 0, 'A non-normalized dense vector was used after corruption.');
    const repairedCorruption = await searchIndex.synchronizeDenseIndex(provider);
    assert(repairedCorruption.status === 'ready' && repairedCorruption.embedded === 1, 'Dense vector corruption did not trigger a single-unit rebuild.');

    const restarted = new SqliteMemoryStore(databasePath);
    const restartedSearchIndex = new SqliteMemorySearchIndex(databasePath, restarted);
    const afterRestart = await hybrid(restartedSearchIndex, request('zephyr semantic query'), query([0, 0, 4]));
    assert(afterRestart.map((candidate) => candidate.unitId).join(',') === afterRepair.map((candidate) => candidate.unitId).join(','), 'Restart changed a healthy hybrid ranking.');

    const failingProvider: DenseEmbeddingProvider = {
      contract: { ...contract, version: 'provider-failure' },
      async embedDocuments() {
        throw new Error('simulated provider failure');
      },
      async embedQuery() {
        throw new Error('simulated provider failure');
      },
    };
    const failed = await searchIndex.synchronizeDenseIndex(failingProvider);
    assert(failed.status === 'error', 'A failed provider call did not leave a diagnosable dense index state.');
    const fallback = await hybrid(searchIndex, request('cobalt lexical'), query([5, 0, 0], failingProvider.contract));
    assert(
      fallback.some((candidate) => candidate.unitId === `memory:${bridge.id}`) && fallback.every((candidate) => candidate.denseRank === undefined),
      'A failed dense provider did not fall back to lexical retrieval only.',
    );

    console.log(JSON.stringify({
      sources: indexed.sources,
      embedded: indexed.embedded,
      semanticTop: semanticOnly[0]?.unitId,
      memoryServiceHybrid: true,
      rrfTop: fused[0]?.unitId,
      preFusionUnion: preFusionUnion.size,
      boundedHybrid: boundedHybrid.length,
      accountUnavailable: noAccount.length,
      repaired: repaired.embedded,
      repairedCorruption: repairedCorruption.embedded,
      restartStable: true,
      providerFailureFallback: fallback.length,
      inputSemantics: contract.inputSemantics,
    }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
