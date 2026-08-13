/**
 * R3-4 typed retrieval trace.
 *
 * Proves that MemoryPort injects a bounded mix of memories plus original
 * knowledge evidence, while a retrieved route still must pass its live
 * landmark gate before it is used.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteMemoryStore } from '../src/harness/memory/storage/sqliteMemoryStore.js';
import { SqliteMemorySearchIndex } from '../src/harness/memory/storage/sqliteMemorySearchIndex.js';
import { MemoryService } from '../src/harness/memory/memoryService.js';
import { KnowledgeStore } from '../src/harness/memory/knowledge/knowledgeStore.js';
import type { RerankCandidate, RerankProvider } from '../src/runtime/llm/client.js';

const origin = 'https://admin.shopify.com';
const account = 'agent-dev-001';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'sellgent-r3-typed-'));
  const databasePath = join(root, 'memory.sqlite');
  try {
    await mkdir(join(root, 'knowledge'));
    await writeFile(
      join(root, 'knowledge', 'orion-pricing-reference.md'),
      '---\nsource: https://example.test/orion-pricing\n---\n\n# Orion pricing reference\n\nApply the Orion price-review rule before proposing a product price change.\n',
      'utf8',
    );
    const store = new SqliteMemoryStore(databasePath);
    const searchIndex = new SqliteMemorySearchIndex(databasePath, store);
    await store.remember({
      kind: 'site_knowledge', origin,
      trigger: 'orion product price review',
      text: 'The product pricing area is where this Shopify site exposes the current selling price.',
    });
    await store.remember({
      kind: 'working_strategy', origin, account,
      trigger: 'orion product price review',
      text: 'For Orion price review, inspect the current price before proposing a change.',
    });
    await store.remember({
      kind: 'route', origin, account,
      trigger: 'orion product price review',
      text: 'Open the product pricing area.',
      route: {
        goal: 'orion product price review',
        path: 'Open the product pricing area.',
        landmarks: [{ name: 'Synthetic Orion pricing landmark', role: 'heading' }],
        capturedAt: `${origin}/store/${account}/products/example`,
      },
    });
    const knowledge = new KnowledgeStore(root, databasePath);
    await knowledge.ensureDerivedIndexes();

    const reranker: RerankProvider = {
      contract: { provider: 'dashscope', model: 'trace-typed-rerank', version: '1' },
      async rerank(_query, candidates) {
        return candidates
          .map((candidate) => ({ unitId: candidate.unitId, score: candidate.text.toLowerCase().includes('orion') ? 0.95 : 0.05 }))
          .sort((left, right) => right.score - left.score || left.unitId.localeCompare(right.unitId))
          .map((result, index) => ({ ...result, rank: index + 1 }));
      },
    };
    const service = new MemoryService({
      store,
      searchIndex,
      reranker,
      rerankPolicy: { candidateLimit: 32, minScore: 0.6, maxResults: 4 },
      account,
      knowledgeStore: knowledge,
      memoryDir: root,
      budget: 32_000,
      charsPerToken: 4,
      pageContext: {
        currentUrl: async () => `${origin}/store/${account}/products`,
        structure: async () => ({ text: 'Products page without synthetic route landmarks.' }),
      } as never,
      llm: {} as never,
    });

    const recalled = await service.recallForCurrentPage('orion product price review');
    assert(recalled.includes('product pricing area'), 'Expected site knowledge was not injected.');
    assert(recalled.includes('inspect the current price'), 'Expected working strategy was not injected.');
    assert(!recalled.includes('Source: https://example.test/orion-pricing'), 'Proactive recall injected knowledge metadata.');
    assert(!recalled.includes('Apply the Orion price-review rule'), 'Proactive recall bypassed retrieve_evidence knowledge discovery.');

    const route = await service.recallRoute('orion product price review');
    assert(route === '', 'A synthetic route bypassed landmark validation.');

    const unscoped = await searchIndex.searchSparse({
      query: 'orion product price review',
      scope: { origin, account: { status: 'unavailable' } },
      kinds: ['working_strategy', 'route'],
      limit: 8,
    });
    assert(unscoped.length === 0, 'Account-scoped strategy or route crossed an unavailable-account boundary.');

    console.log(JSON.stringify({ memoryEvidence: true, proactiveKnowledgeWithheld: true, routeLandmarkWithheld: true, scopeIsolated: true }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
