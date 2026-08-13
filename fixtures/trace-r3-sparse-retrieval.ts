/**
 * R3-1 sparse retrieval trace.
 *
 * Builds the R0 corpus into an isolated SQLite file, then verifies scoped
 * lexical retrieval for memory, knowledge, and routes; CJK/identifier query
 * normalization; and deterministic rebuild after index damage.
 */
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  type SparseCandidate,
  type SparseRetrievalRequest,
} from '../src/harness/memory/storage/retrievalTypes.js';
import { migrateJsonlMemoryStore } from '../src/harness/memory/storage/migration.js';
import { SqliteMemoryStore } from '../src/harness/memory/storage/sqliteMemoryStore.js';
import { SqliteMemorySearchIndex } from '../src/harness/memory/storage/sqliteMemorySearchIndex.js';
import { MemoryService } from '../src/harness/memory/memoryService.js';
import { KnowledgeStore } from '../src/harness/memory/knowledge/knowledgeStore.js';

const r0Dir = resolve(process.cwd(), 'memory', 'r0');

interface Query {
  id: string;
  query: string;
  scope: { origin: string; account: string };
  expectedEvidenceIds: { memory: string[]; knowledge: string[] };
  forbiddenEvidenceIds: string[];
}

interface Manifest {
  queries: Query[];
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function request(
  query: string,
  scope: Query['scope'],
  limit = 80,
  kinds: SparseRetrievalRequest['kinds'] = ['site_knowledge', 'working_strategy', 'route', 'knowledge'],
): SparseRetrievalRequest {
  return {
    query,
    scope: { origin: scope.origin, account: { status: 'identified', id: scope.account } },
    kinds,
    limit,
  };
}

function ids(candidates: readonly SparseCandidate[]): string[] {
  return candidates.map((candidate) => candidate.unitId);
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'sellgent-r3-sparse-'));
  const databasePath = join(root, 'memory.sqlite');
  try {
    const manifest = JSON.parse(await readFile(join(r0Dir, 'r0-manifest.json'), 'utf8')) as Manifest;
    const productTask = manifest.queries.find((query) => query.id === 'r0-real-products-index-01');
    const firstAnchor = manifest.queries.find((query) => query.id === 'r0-query-01');
    assert(productTask && firstAnchor, 'R0 manifest is missing required sparse retrieval probes.');

    await cp(join(r0Dir, 'knowledge'), join(root, 'knowledge'), { recursive: true });
    const store = new SqliteMemoryStore(databasePath);
    const searchIndex = new SqliteMemorySearchIndex(databasePath, store);
    await migrateJsonlMemoryStore(join(r0Dir, 'memories.jsonl'), store);
    const knowledge = new KnowledgeStore(root, databasePath);
    await knowledge.ensureDerivedIndexes();

    const productCandidates = await searchIndex.searchSparse(request(productTask.query, productTask.scope, 400));
    const productMemory = await searchIndex.searchSparse(
      request(productTask.query, productTask.scope, 8, ['site_knowledge', 'working_strategy']),
    );
    assert(
      ids(productMemory).includes(`memory:${productTask.expectedEvidenceIds.memory[0]}`),
      'The real Products task did not retrieve its old site memory.',
    );
    const service = new MemoryService({
      store,
      searchIndex,
      account: productTask.scope.account,
      pageContext: {
        currentUrl: async () => `${productTask.scope.origin}/store/agent-dev-001/products`,
      } as never,
      llm: {} as never,
    });
    const renderedProductMemory = await service.recallForCurrentPage(productTask.query);
    assert(
      renderedProductMemory.includes('visible product-management controls'),
      'MemoryService did not inject the sparse-retrieved Products memory.',
    );

    const namedKnowledge = await searchIndex.searchSparse(
      request('shopify-products-overview', productTask.scope, 8, ['knowledge']),
    );
    assert(
      namedKnowledge[0]?.name === 'shopify-products-overview',
      'An exact knowledge document name did not rank first.',
    );
    assert(
      !productCandidates.some((candidate) =>
        productTask.forbiddenEvidenceIds.some((id) => candidate.unitId === `memory:${id}`),
      ),
      'A forbidden account/origin memory entered a scoped candidate set.',
    );

    const anchorCandidates = await searchIndex.searchSparse(
      request(firstAnchor.query, firstAnchor.scope, 80, ['site_knowledge', 'working_strategy']),
    );
    for (const id of firstAnchor.expectedEvidenceIds.memory) {
      assert(
        ids(anchorCandidates).includes(`memory:${id}`),
        `Expected memory ${id} was not retrieved. Rank: ${anchorCandidates.find((candidate) => candidate.unitId === `memory:${id}`)?.lexicalRank ?? 'none'}.`,
      );
    }

    const markerCandidates = await searchIndex.searchSparse(request('R0-DOC-005-variant-sku', firstAnchor.scope, 10));
    assert(
      markerCandidates.some((candidate) => candidate.kind === 'knowledge' && candidate.name === 'r0-shopify-005-variant-sku'),
      'A hyphenated retrieval marker did not retrieve its knowledge chunk.',
    );

    const routeCandidates = await searchIndex.searchSparse(request(firstAnchor.query, firstAnchor.scope, 8, ['route']));
    assert(
      ids(routeCandidates).includes('memory:r0-route-0001'),
      'An exact route goal did not retrieve its route candidate.',
    );

    await store.remember({
      kind: 'site_knowledge',
      origin: firstAnchor.scope.origin,
      text: '产品状态字段决定商品是草稿、活跃还是已归档。',
      trigger: '检查产品状态',
    });
    const chineseCandidates = await searchIndex.searchSparse(request('产品状态', firstAnchor.scope, 10));
    assert(
      chineseCandidates.some((candidate) => candidate.memory?.text.includes('产品状态字段')),
      'A Chinese two-character/bigram query did not retrieve its matching memory.',
    );

    const noAccount = await searchIndex.searchSparse({
      query: firstAnchor.query,
      scope: { origin: firstAnchor.scope.origin, account: { status: 'unavailable' } },
      kinds: ['working_strategy', 'route'],
      limit: 20,
    });
    assert(noAccount.length === 0, 'Account-scoped memories were retrievable without an identified account.');

    const beforeDamage = ids(await searchIndex.searchSparse(request(productTask.query, productTask.scope, 400)));
    const db = new DatabaseSync(databasePath);
    db.prepare('DELETE FROM sparse_retrieval_units WHERE unit_id = ?').run(`memory:${productTask.expectedEvidenceIds.memory[0]}`);
    db.close();
    const repaired = await searchIndex.searchSparse(request(productTask.query, productTask.scope, 400));
    assert(
      ids(repaired).join(',') === beforeDamage.join(','),
      `Sparse index repair changed a stable ranking at ${beforeDamage.findIndex((id, index) => id !== ids(repaired)[index])}. ` +
        `Before ${beforeDamage.length}: ${beforeDamage.slice(0, 8).join(', ')}. ` +
        `After ${ids(repaired).length}: ${ids(repaired).slice(0, 8).join(', ')}.`,
    );

    const restarted = new SqliteMemoryStore(databasePath);
    const restartedSearchIndex = new SqliteMemorySearchIndex(databasePath, restarted);
    const afterRestart = await restartedSearchIndex.searchSparse(request(productTask.query, productTask.scope, 400));
    assert(ids(afterRestart).join(',') === beforeDamage.join(','), 'Restart changed a healthy sparse ranking.');

    console.log(JSON.stringify({
      productTop: ids(productCandidates).slice(0, 8),
      productMemoryTop: ids(productMemory),
      anchorTop: ids(anchorCandidates).slice(0, 8),
      namedKnowledgeTop: ids(namedKnowledge).slice(0, 3),
      markerTop: ids(markerCandidates).slice(0, 3),
      routeTop: ids(routeCandidates).slice(0, 3),
      chineseTop: ids(chineseCandidates).slice(0, 3),
      accountUnavailable: noAccount.length,
      rebuilt: true,
      restartStable: true,
    }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
