/**
 * R3-2 live dense-index trace.
 *
 * Copies the synthetic R0 corpus into a temporary SQLite database, embeds every
 * retrieval unit through the explicitly configured provider, verifies vector
 * storage and hybrid retrieval, then proves a restart performs no re-embedding.
 * It never opens the user's runtime memory database or prints vector values.
 */
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../src/runtime/config/config.js';
import { createEmbeddingClient } from '../src/runtime/llm/client.js';
import {
  type SparseRetrievalRequest,
} from '../src/harness/memory/storage/retrievalTypes.js';
import { migrateJsonlMemoryStore } from '../src/harness/memory/storage/migration.js';
import { SqliteMemoryStore } from '../src/harness/memory/storage/sqliteMemoryStore.js';
import { SqliteMemorySearchIndex } from '../src/harness/memory/storage/sqliteMemorySearchIndex.js';
import { fuseProfiledCandidates } from '../src/harness/memory/retrieval/ranking.js';
import { KnowledgeStore } from '../src/harness/memory/knowledge/knowledgeStore.js';

const r0Dir = resolve(process.cwd(), 'memory', 'r0');

interface ProductQuery {
  query: string;
  scope: { origin: string; account: string };
  expectedEvidenceIds: { memory: string[] };
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function request(query: ProductQuery): SparseRetrievalRequest {
  return {
    query: query.query,
    scope: { origin: query.scope.origin, account: { status: 'identified', id: query.scope.account } },
    kinds: ['site_knowledge', 'working_strategy', 'knowledge'],
    limit: 40,
  };
}

async function main(): Promise<void> {
  const config = loadConfig();
  assert(config.embedding, 'Set EMBEDDING_ENABLED=true and the required EMBEDDING_* variables before running this trace.');
  const root = await mkdtemp(join(tmpdir(), 'sellgent-r3-live-dense-'));
  const databasePath = join(root, 'memory.sqlite');
  try {
    const embedding = createEmbeddingClient(config.embedding.provider, {
      apiKey: config.embedding.apiKey,
      baseURL: config.embedding.baseURL,
      model: config.embedding.model,
      dimensions: config.embedding.dimensions,
      version: config.embedding.version,
      timeoutMs: config.embedding.timeoutMs,
      retry: config.retry,
    });
    await cp(join(r0Dir, 'knowledge'), join(root, 'knowledge'), { recursive: true });
    const store = new SqliteMemoryStore(databasePath);
    const searchIndex = new SqliteMemorySearchIndex(databasePath, store);
    await migrateJsonlMemoryStore(join(r0Dir, 'memories.jsonl'), store);
    const knowledge = new KnowledgeStore(root, databasePath);
    await knowledge.ensureDerivedIndexes();

    const indexed = await searchIndex.synchronizeDenseIndex(embedding);
    assert(indexed.status === 'ready' && indexed.sources > 4_000, 'Live dense indexing did not cover the R0-scale corpus.');
    assert(indexed.embedded === indexed.sources, 'The first live dense indexing run did not write every source vector.');

    const db = new DatabaseSync(databasePath);
    const vectors = db
      .prepare(
        `SELECT count(*) AS count, min(length(vector)) AS min_bytes, max(length(vector)) AS max_bytes
         FROM retrieval_embeddings WHERE model_id = ? AND status = 'ready'`,
      )
      .get(indexed.modelId) as { count: number; min_bytes: number; max_bytes: number };
    const state = db
      .prepare(`SELECT status FROM retrieval_index_state WHERE component = 'dense-retrieval'`)
      .get() as { status: string } | undefined;
    db.close();
    const expectedBytes = config.embedding.dimensions * Float32Array.BYTES_PER_ELEMENT;
    assert(vectors.count === indexed.sources, 'SQLite vector row count did not equal retrieval source count.');
    assert(vectors.min_bytes === expectedBytes && vectors.max_bytes === expectedBytes, 'SQLite stored an unexpected vector byte length.');
    assert(state?.status === 'ready', 'Dense index state was not ready after a complete live build.');

    const manifest = JSON.parse(await readFile(join(r0Dir, 'r0-manifest.json'), 'utf8')) as { queries: Array<ProductQuery & { id: string }> };
    const productTask = manifest.queries.find((item) => item.id === 'r0-real-products-index-01');
    assert(productTask, 'R0 Products query is missing from the manifest.');
    const queryVector = await embedding.embedQuery(productTask.query);
    const input = request(productTask);
    const [lexical, semantic] = await Promise.all([
      searchIndex.searchSparse(input),
      searchIndex.searchDense(input, { contract: embedding.contract, vector: queryVector }),
    ]);
    const candidates = fuseProfiledCandidates(lexical, semantic).slice(0, input.limit);
    assert(
      candidates.some((candidate) => candidate.unitId === `memory:${productTask.expectedEvidenceIds.memory[0]}`),
      'The live hybrid path lost the Products task evidence.',
    );

    const restarted = new SqliteMemoryStore(databasePath);
    const restartedSearchIndex = new SqliteMemorySearchIndex(databasePath, restarted);
    const repeated = await restartedSearchIndex.synchronizeDenseIndex(embedding);
    assert(repeated.status === 'ready' && repeated.embedded === 0 && repeated.reused === indexed.sources, 'Restart re-embedded a compatible live dense index.');

    console.log(JSON.stringify({
      model: embedding.contract.model,
      dimensions: config.embedding.dimensions,
      sources: indexed.sources,
      vectors: vectors.count,
      bytesPerVector: expectedBytes,
      hybridEvidence: true,
      restartReused: repeated.reused,
    }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
