/**
 * R5-1 evidence-pack delivery trace.
 *
 * Success check: production retrieval returns stable, source-backed evidence
 * packs; adjacent overlapping Markdown chunks retain both unique sides while
 * sharing the overlap once, conflicts remain parallel, empty retrieval stays
 * empty, and a route path never crosses the evidence boundary.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { LlmClient, RerankProvider } from '../src/runtime/llm/client.js';
import { SqliteMemoryStore } from '../src/harness/memory/storage/sqliteMemoryStore.js';
import { SqliteMemorySearchIndex } from '../src/harness/memory/storage/sqliteMemorySearchIndex.js';
import { MemoryService } from '../src/harness/memory/memoryService.js';
import { renderEvidencePack, type EvidencePack } from '../src/harness/memory/retrieval/evidencePack.js';
import { KnowledgeStore } from '../src/harness/memory/knowledge/knowledgeStore.js';

const ORIGIN = 'https://admin.shopify.com';
const ACCOUNT = 'agent-dev-001';

type Scenario = 'overlap' | 'conflict' | 'negative' | 'route';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function payloadOf(messages: ChatCompletionMessageParam[]): Record<string, any> {
  const content = messages.at(-1)?.content;
  assert(typeof content === 'string', 'Controller call did not contain a JSON payload.');
  return JSON.parse(content) as Record<string, any>;
}

function idsContaining(payload: Record<string, any>, phrase: string): string[] {
  return (payload.evidence as Array<Record<string, any>> ?? [])
    .filter((item) => String(item.text ?? '').includes(phrase))
    .map((item) => String(item.evidenceId));
}

class TraceControllerLlm implements LlmClient {
  calls = 0;

  constructor(private readonly scenario: Scenario) {}

  async chat(messages: ChatCompletionMessageParam[]): Promise<any> {
    this.calls++;
    if (this.calls === 1) return {
      text: JSON.stringify({
        version: 'retrieval-plan-v1',
        intents: [{
          intentId: 'intent-1',
          question: this.question(),
          query: this.query(),
          kinds: this.scenario === 'route' ? ['route'] : ['knowledge'],
          exactTerms: [],
          requiredEvidence: 'Direct source evidence for this trace scenario.',
          rewriteReason: 'identity',
        }],
      }),
      toolCalls: [], raw: [],
    };

    const payload = payloadOf(messages);
    if (this.scenario === 'overlap') {
      const selected = [
        ...idsContaining(payload, 'LEFT-UNIQUE'),
        ...idsContaining(payload, 'RIGHT-UNIQUE'),
      ];
      assert(selected.length === 2, 'The overlap trace did not retrieve the adjacent source chunks.');
      return this.assessment('sufficient', selected, []);
    }
    if (this.scenario === 'conflict') {
      const ruleA = idsContaining(payload, '\nTRACKED-RULE')[0];
      const ruleB = idsContaining(payload, '\nUNTRACKED-RULE')[0];
      assert(ruleA && ruleB, 'The conflict trace did not retrieve both rules.');
      return {
        text: JSON.stringify({
          status: 'insufficient',
          intents: [{
            intentId: 'intent-1', evidence: [], sufficiency: 'insufficient', selectedEvidenceIds: [],
            missingEvidence: ['The judge failed to structure the explicit textual conflict.'],
          }],
          conflicts: [],
        }),
        toolCalls: [], raw: [],
      };
    }
    if (this.scenario === 'route') {
      const route = idsContaining(payload, 'Open products and choose')[0];
      assert(route, 'The route trace did not retrieve its route candidate.');
      return this.assessment('sufficient', [route], []);
    }

    const retryPlan = this.calls === 2 ? {
      version: 'retrieval-plan-v1',
      intents: [{
        intentId: 'intent-1', question: this.question(), query: 'employee PTO absence leave policy',
        kinds: ['knowledge'], exactTerms: ['PTO'],
        requiredEvidence: 'A current employee PTO policy source.', rewriteReason: 'synonym_expansion',
      }],
    } : undefined;
    return {
      text: JSON.stringify({
        status: 'insufficient',
        intents: [{
          intentId: 'intent-1', evidence: [], sufficiency: 'insufficient', selectedEvidenceIds: [],
          missingEvidence: ['No current employee PTO source exists in the scoped corpus.'],
        }],
        conflicts: [],
        ...(retryPlan ? { retryPlan } : {}),
      }),
      toolCalls: [], raw: [],
    };
  }

  private assessment(status: 'sufficient' | 'conflict', ids: string[], conflicts: unknown[]): any {
    return {
      text: JSON.stringify({
        status,
        intents: [{
          intentId: 'intent-1',
          evidence: ids.map((evidenceId, index) => ({
            evidenceId,
            relevance: 'direct',
            support: status === 'conflict' && index > 0 ? 'contradicts' : 'supports',
            reason: 'Direct evidence selected by this trace.',
          })),
          sufficiency: status === 'conflict' ? 'conflict' : 'sufficient',
          selectedEvidenceIds: status === 'conflict' ? [] : ids,
          missingEvidence: [],
        }],
        conflicts,
      }),
      toolCalls: [], raw: [],
    };
  }

  private query(): string {
    return {
      overlap: 'packtrace continuity LEFT-UNIQUE RIGHT-UNIQUE',
      conflict: 'packtrace inventory TRACKED-RULE UNTRACKED-RULE',
      negative: 'employee PTO policy',
      route: 'packtrace product route',
    }[this.scenario];
  }

  private question(): string {
    return {
      overlap: 'What is the complete continuity procedure?',
      conflict: 'Which inventory tracking rule applies?',
      negative: 'What is the employee PTO policy?',
      route: 'Is there a stored product route?',
    }[this.scenario];
  }
}

function reranker(): RerankProvider {
  return {
    contract: { provider: 'trace', model: 'r5-evidence-pack-rerank', version: '1' },
    async rerank(query, candidates) {
      const q = query.toLowerCase();
      return candidates.map((candidate) => {
        const text = candidate.text.toLowerCase();
        const selected =
          (q.includes('packtrace continuity') && text.includes('packtrace continuity')) ||
          (q.includes('packtrace inventory') && (text.includes('tracked-rule') || text.includes('untracked-rule'))) ||
          (q.includes('packtrace product route') && text.includes('open products and choose'));
        return { unitId: candidate.unitId, score: selected ? 0.99 : 0.01, rank: selected ? 1 : 2 };
      });
    },
  };
}

function continuityDocument(): string {
  const blocks = Array.from({ length: 16 }, (_, index) => {
    const marker = index === 0 ? 'LEFT-UNIQUE' : index === 12 ? 'SHARED-OVERLAP' : index === 15 ? 'RIGHT-UNIQUE' : `STEP-${index + 1}`;
    const filler = Array.from({ length: 12 }, () => 'continuity').join(' ');
    return `PACKTRACE CONTINUITY ${marker}: ${filler}.`;
  });
  return `---\nsource: https://help.shopify.com/packtrace/continuity\n---\n\n# Continuity procedure\n\n${blocks.join('\n\n')}\n`;
}

async function serviceFor(root: string, scenario: Scenario): Promise<MemoryService> {
  const database = join(root, 'memory.sqlite');
  const store = new SqliteMemoryStore(database);
  const searchIndex = new SqliteMemorySearchIndex(database, store);
  if (scenario === 'route') {
    await store.remember({
      kind: 'route', origin: ORIGIN, account: ACCOUNT, trigger: 'packtrace product route',
      text: 'Open products and choose the target product.',
      route: {
        goal: 'packtrace product route', path: 'Open products and choose the target product.',
        landmarks: [{ role: 'heading', name: 'Missing live landmark' }], capturedAt: `${ORIGIN}/store/${ACCOUNT}/products`,
      },
    });
  }
  const knowledge = new KnowledgeStore(root, database);
  await knowledge.ensureDerivedIndexes();
  return new MemoryService({
    store, searchIndex, reranker: reranker(), rerankPolicy: { candidateLimit: 16, minScore: 0.6, maxResults: 8 },
    account: ACCOUNT, knowledgeStore: knowledge, memoryDir: root, budget: 32_000,
    pageContext: {
      currentUrl: async () => `${ORIGIN}/store/${ACCOUNT}/products`,
      structure: async () => ({ text: 'Products page does not contain the stored route landmark.' }),
    } as never,
    llm: new TraceControllerLlm(scenario),
  });
}

function occurrenceCount(text: string, phrase: string): number {
  return text.split(phrase).length - 1;
}

function assertStableMetadata(pack: EvidencePack): void {
  for (const item of pack.items) {
    assert(item.evidenceId && item.contentHash && item.source, 'Evidence item lost stable provenance metadata.');
    assert(item.retrievalRounds.length > 0, 'Evidence item lost its retrieval round.');
  }
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'sellgent-r5-evidence-pack-'));
  try {
    await mkdir(join(root, 'knowledge'));
    await mkdir(join(root, ACCOUNT));
    await writeFile(join(root, 'knowledge', 'continuity.md'), continuityDocument(), 'utf8');
    await writeFile(join(root, 'knowledge', 'tracked.md'), '---\nsource: https://help.shopify.com/packtrace/tracked\n---\n\n# Inventory\n\nTRACKED-RULE\n\nInventory is tracked for this trace scope.\n', 'utf8');
    await writeFile(join(root, 'knowledge', 'untracked.md'), '---\nsource: https://help.shopify.com/packtrace/untracked\n---\n\n# Inventory\n\nUNTRACKED-RULE\n\nInventory is not tracked for this trace scope.\n', 'utf8');

    const overlap = await serviceFor(root, 'overlap');
    const overlapResult = await overlap.retrieveEvidence('What is the complete continuity procedure?', 'What is the complete continuity procedure?');
    const overlapItem = overlapResult.pack.items[0];
    assert(overlapResult.pack.status === 'reliable_evidence', 'Adjacent overlap scenario did not return reliable evidence.');
    assert(overlapResult.pack.items.length === 1, 'Adjacent chunks with an exact Markdown overlap were not coalesced.');
    assert(overlapItem?.sourceChunkIds?.length === 2, 'Merged evidence did not retain both source chunk IDs.');
    assert(overlapItem.ordinalRange && overlapItem.ordinalRange.end > overlapItem.ordinalRange.start, 'Merged evidence did not retain its ordinal range.');
    assert(overlapItem.body.includes('LEFT-UNIQUE') && overlapItem.body.includes('RIGHT-UNIQUE'), 'Coalescing discarded unique content from one adjacent chunk.');
    assert(occurrenceCount(overlapItem.body, 'SHARED-OVERLAP') === 1, 'The shared overlap block was injected more than once.');
    assertStableMetadata(overlapResult.pack);

    const conflict = await serviceFor(root, 'conflict');
    const conflictResult = await conflict.retrieveEvidence('Which inventory tracking rule applies?', 'Which inventory tracking rule applies?');
    assert(conflictResult.pack.status === 'conflict', `Conflicting source rules were not returned as conflict (got ${conflictResult.pack.status}).`);
    assert(conflictResult.pack.items.length === 2, 'Conflicting evidence was silently merged or dropped.');
    assert(conflictResult.pack.conflicts.length === 1, 'Conflict group was not delivered with the evidence pack.');
    assertStableMetadata(conflictResult.pack);

    const negative = await serviceFor(root, 'negative');
    const negativeResult = await negative.retrieveEvidence('What is the employee PTO policy?', 'What is the employee PTO policy?');
    assert(negativeResult.pack.status === 'no_reliable_evidence', 'Negative query did not fail closed.');
    assert(negativeResult.pack.items.length === 0 && negativeResult.pack.rounds === 2, 'Negative query injected evidence or skipped its bounded retry.');

    const route = await serviceFor(root, 'route');
    const routeResult = await route.retrieveEvidence('Is there a stored product route?', 'Is there a stored product route?');
    const routeText = renderEvidencePack(routeResult.pack);
    assert(routeResult.pack.routeCandidate && routeResult.pack.items.length === 0, 'Route candidate was not isolated from ordinary evidence.');
    assert(!routeText.includes('Path: Open products') && !routeText.includes('Open products and choose the target product.'), 'Route path crossed the evidence boundary before validation.');
    assert(routeText.includes('untrusted, possibly stale reference materials'), 'The evidence pack lost its fixed safety framing.');
    assert(await route.recallRoute('packtrace product route') === '', 'Route candidate bypassed deterministic live landmark validation.');

    console.log(JSON.stringify({
      overlapItems: overlapResult.pack.items.length,
      overlapSourceChunks: overlapItem.sourceChunkIds?.length ?? 0,
      conflictItems: conflictResult.pack.items.length,
      conflictGroups: conflictResult.pack.conflicts.length,
      negativeRounds: negativeResult.pack.rounds,
      routeBodyItems: routeResult.pack.items.length,
      routeCandidate: Boolean(routeResult.pack.routeCandidate),
    }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : String(error)); process.exit(1); });
