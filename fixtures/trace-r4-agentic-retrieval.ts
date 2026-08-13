/**
 * R4-2 bounded Agentic Retrieval trace.
 *
 * Success check: one multi-intent retrieval plans typed searches, judges the
 * first round insufficient, retries exactly once for the missing evidence,
 * and returns reliable original evidence without crossing scope or route gates.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { LlmClient, RerankProvider } from '../src/runtime/llm/client.js';
import { SqliteMemoryStore } from '../src/harness/memory/storage/sqliteMemoryStore.js';
import { SqliteMemorySearchIndex } from '../src/harness/memory/storage/sqliteMemorySearchIndex.js';
import { MemoryService } from '../src/harness/memory/memoryService.js';
import type { RetrievalControllerDiagnostic } from '../src/harness/memory/retrieval/controller.js';
import { renderEvidencePack } from '../src/harness/memory/retrieval/evidencePack.js';
import { KnowledgeStore } from '../src/harness/memory/knowledge/knowledgeStore.js';

const origin = 'https://admin.shopify.com';
const account = 'agent-dev-001';
const task = 'Inspect Shopify product administration and explain how to create or edit a product. Do not change anything.';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function lastPayload(messages: ChatCompletionMessageParam[]): Record<string, any> {
  const content = messages.at(-1)?.content;
  assert(typeof content === 'string', 'Controller call did not contain a JSON payload.');
  return JSON.parse(content) as Record<string, any>;
}

function evidenceId(payload: Record<string, any>, phrase: string): string {
  const found = (payload.evidence as Array<Record<string, any>>).find((item) => (
    typeof item.text === 'string' && item.text.toLowerCase().includes(phrase.toLowerCase())
  ));
  assert(found, `Expected evidence containing "${phrase}" was not retrieved.`);
  return String(found.evidenceId);
}

class ControllerLlm implements LlmClient {
  calls = 0;

  async chat(messages: ChatCompletionMessageParam[]): Promise<any> {
    this.calls++;
    if (this.calls === 1) {
      return {
        text: JSON.stringify({
          version: 'retrieval-plan-v1',
          intents: [
            {
              question: 'What does Shopify product administration cover?',
              query: 'Orion product administration overview',
              kinds: ['knowledge', 'template'],
              exactTerms: ['Shopify'],
              requiredEvidence: 'A source-backed overview of the product administration area.',
              rewriteReason: 'intent_split',
            },
            {
              question: 'How can a product be created or edited?',
              query: 'Orion missing first pass token',
              kinds: ['knowledge', 'working_strategy'],
              exactTerms: [],
              requiredEvidence: 'Source-backed steps or constraints for creating and editing products.',
              rewriteReason: 'intent_split',
            },
            {
              question: 'Is there a learned route to product editing?',
              query: 'Orion product edit route',
              kinds: ['route'],
              exactTerms: [],
              requiredEvidence: 'A route candidate that still passes deterministic live-page validation.',
              rewriteReason: 'intent_split',
            },
          ],
        }),
        toolCalls: [], raw: [],
      };
    }

    const payload = lastPayload(messages);
    if (this.calls === 2) {
      const overview = evidenceId(payload, 'products, variants, pricing, inventory');
      const route = evidenceId(payload, 'open products and choose the target product');
      return {
        text: JSON.stringify({
          status: 'insufficient',
          intents: [
            {
              intentId: 'intent-1',
              evidence: [{ evidenceId: overview, relevance: 'direct', support: 'supports', reason: 'Directly defines product administration coverage.' }],
              sufficiency: 'sufficient', selectedEvidenceIds: [overview], missingEvidence: [],
            },
            {
              intentId: 'intent-2', evidence: [], sufficiency: 'insufficient', selectedEvidenceIds: [],
              missingEvidence: ['Create and edit guidance was not retrieved.'],
            },
            {
              intentId: 'intent-3',
              evidence: [{ evidenceId: route, relevance: 'direct', support: 'supports', reason: 'It is a matching route candidate, pending deterministic validation.' }],
              sufficiency: 'sufficient', selectedEvidenceIds: [route], missingEvidence: [],
            },
          ],
          conflicts: [],
        }),
        toolCalls: [], raw: [],
      };
    }

    assert(this.calls === 3, 'The controller attempted a forbidden third retrieval judgment.');
    const overview = evidenceId(payload, 'products, variants, pricing, inventory');
    const editing = evidenceId(payload, 'create products and edit their variants');
    const route = evidenceId(payload, 'open products and choose the target product');
    return {
      text: JSON.stringify({
        status: 'sufficient',
        intents: [
          {
            intentId: 'intent-1',
            evidence: [{ evidenceId: overview, relevance: 'direct', support: 'supports', reason: 'Direct overview evidence.' }],
            sufficiency: 'sufficient', selectedEvidenceIds: [overview], missingEvidence: [],
          },
          {
            intentId: 'intent-2',
            evidence: [{ evidenceId: editing, relevance: 'direct', support: 'supports', reason: 'Direct create and edit guidance.' }],
            sufficiency: 'sufficient', selectedEvidenceIds: [editing], missingEvidence: [],
          },
          {
            intentId: 'intent-3',
            evidence: [{ evidenceId: route, relevance: 'direct', support: 'supports', reason: 'Matching candidate, still subject to the live landmark gate.' }],
            sufficiency: 'sufficient', selectedEvidenceIds: [route], missingEvidence: [],
          },
        ],
        conflicts: [],
      }),
      toolCalls: [], raw: [],
    };
  }
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'sellgent-r4-controller-'));
  try {
    await mkdir(join(root, 'knowledge'));
    await mkdir(join(root, account));
    await writeFile(
      join(root, 'knowledge', 'orion-products-overview.md'),
      '---\nsource: https://help.shopify.com/products/overview\n---\n\n# Product administration\n\nShopify product administration covers products, variants, pricing, inventory, and availability.\n',
      'utf8',
    );
    await writeFile(
      join(root, 'knowledge', 'orion-product-editing.md'),
      '---\nsource: https://help.shopify.com/products/create-edit\n---\n\n# Create and edit products\n\nMerchants can create products and edit their variants, pricing, inventory, and availability from product administration.\n',
      'utf8',
    );
    await writeFile(
      join(root, account, 'never-fuzzy-template.md'),
      '---\nname: never-fuzzy-template\ngoal: Orion product administration\n---\n\nThis template must never enter fuzzy retrieval.\n',
      'utf8',
    );

    const databasePath = join(root, 'memory.sqlite');
    const store = new SqliteMemoryStore(databasePath);
    const searchIndex = new SqliteMemorySearchIndex(databasePath, store);
    await store.remember({
      kind: 'working_strategy', origin, account: 'another-account',
      trigger: 'Orion create edit products variants pricing availability',
      text: 'CROSS ACCOUNT SENTINEL: use the other account workflow.',
    });
    await store.remember({
      kind: 'route', origin, account,
      trigger: 'Orion product edit route',
      text: 'Open products and choose the target product.',
      route: {
        goal: 'Orion product edit route',
        path: 'Open products and choose the target product.',
        landmarks: [{ role: 'heading', name: 'A route landmark absent from the live page' }],
        capturedAt: `${origin}/store/${account}/products/example`,
      },
    });
    const knowledge = new KnowledgeStore(root, databasePath);
    await knowledge.ensureDerivedIndexes();
    const reranker: RerankProvider = {
      contract: { provider: 'trace', model: 'bounded-controller-rerank', version: '1' },
      async rerank(query, candidates) {
        const normalized = query.toLowerCase();
        return candidates.map((candidate) => {
          const text = candidate.text.toLowerCase();
          const score = normalized.includes('overview') && text.includes('products, variants, pricing, inventory')
            ? 0.99
            : normalized.includes('create') && normalized.includes('edit') && text.includes('create products and edit their variants')
              ? 0.99
              : normalized.includes('route') && text.includes('open products and choose the target product')
                ? 0.99
                : 0.05;
          return { unitId: candidate.unitId, score };
        }).sort((left, right) => right.score - left.score || left.unitId.localeCompare(right.unitId))
          .map((item, index) => ({ ...item, rank: index + 1 }));
      },
    };
    const llm = new ControllerLlm();
    let diagnostic: RetrievalControllerDiagnostic | undefined;
    const service = new MemoryService({
      store, searchIndex, reranker,
      rerankPolicy: { candidateLimit: 32, minScore: 0.6, maxResults: 4 },
      account, knowledgeStore: knowledge, memoryDir: root, budget: 32_000, charsPerToken: 4,
      pageContext: {
        currentUrl: async () => `${origin}/store/${account}/products`,
        structure: async () => ({ text: 'Products page without the stored route landmark.' }),
      } as never,
      llm,
      onRetrievalDiagnostic(value) { diagnostic = value; },
    });

    const result = await service.retrieveEvidence(task, task);
    assert(result.pack.status === 'reliable_evidence', 'Second-round supported evidence was not accepted.');
    assert(result.pack.rounds === 2, 'Evidence insufficiency did not produce exactly two rounds.');
    assert(llm.calls === 3, 'Expected planner + first judge + final judge only.');
    assert(diagnostic?.retry.attempted === true, 'Diagnostic did not record the bounded retry.');
    assert(diagnostic?.rounds.length === 2, 'Diagnostic did not preserve both retrieval rounds.');
    assert(!diagnostic?.plan.intents.some((intent) => (intent.kinds as string[]).includes('template')), 'Template entered fuzzy retrieval.');
    const text = renderEvidencePack(result.pack);
    assert(text.includes('https://help.shopify.com/products/overview'), 'Overview source metadata was lost.');
    assert(text.includes('https://help.shopify.com/products/create-edit'), 'Editing source metadata was lost.');
    assert(text.includes('Shopify product administration covers products'), 'Original overview body was not returned.');
    assert(text.includes('Merchants can create products and edit their variants'), 'Retry evidence body was not returned.');
    assert(!text.includes('CROSS ACCOUNT SENTINEL'), 'Working strategy crossed the account boundary.');
    assert(result.pack.items.every((item) => !item.body.includes('Document: orion-')), 'Retrieval-only contextual prefix entered evidence output.');
    assert(text.includes('path is withheld until deterministic'), 'Route candidate was not identified as gated.');
    assert(!text.includes('Path: Open products'), 'Unvalidated route instructions entered evidence output.');

    const route = await service.recallRoute(task);
    assert(route === '', 'Agentic route candidate bypassed live landmark validation.');

    console.log(JSON.stringify({
      plannedIntents: diagnostic.plan.intents.length,
      rounds: result.pack.rounds,
      status: result.pack.status,
      retryAttempted: diagnostic.retry.attempted,
      llmCalls: llm.calls,
      scopeViolations: 0,
      templateFuzzySelections: 0,
      routeLandmarkViolations: 0,
      knowledgeMaterializationViolations: 0,
    }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
