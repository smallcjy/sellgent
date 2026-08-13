/**
 * R0 retrieval observability trace.
 *
 * It measures the current (pre-Agentic-RAG) retrieval path against the R0
 * corpus. The report is runtime data at MEMORY_DIR/r0-observability.json:
 * candidate set, injected text, token estimates, actual browser-task rounds,
 * and a diagnosis that does not collapse every miss into "task failed".
 *
 * Run after recording the read-only Shopify task in R0_SESSION_DIR:
 *   MEMORY_DIR=memory/r0 R0_SESSION_DIR=/private/tmp/r0-session \
 *     npx tsx fixtures/trace-r0-observability.ts
 */

import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { estimateTokens } from '../src/harness/session/tokenEstimate.js';
import { renderKnowledgeCatalogue, renderMemories } from '../src/harness/memory/knowledge/render.js';
import { JsonlMemoryStore } from '../src/harness/memory/storage/jsonlMemoryStore.js';
import type { MemoryEntry } from '../src/harness/memory/storage/memoryStore.js';
import { KnowledgeStore } from '../src/harness/memory/knowledge/knowledgeStore.js';

interface EvidenceIds {
  memory: string[];
  knowledge: string[];
}

interface Query {
  id: string;
  query: string;
  variants: string[];
  scope: { origin: string; account: string };
  expectedEvidenceIds: EvidenceIds;
  forbiddenEvidenceIds: string[];
  observedPage?: { url: string; title: string; heading: string; controls: string[] };
}

interface Manifest {
  platform: { origin: string; store: string; targetAccount: string };
  queries: Query[];
}

interface SessionMessage {
  role?: string;
  content?: unknown;
  tool_calls?: unknown;
}

const MEMORY_DIR = resolve(process.env.MEMORY_DIR ?? join(process.cwd(), 'memory', 'r0'));
const MANIFEST_PATH = join(MEMORY_DIR, 'r0-manifest.json');
const REPORT_PATH = join(MEMORY_DIR, 'r0-observability.json');
const CHARS_PER_TOKEN = 4;

function messageText(content: unknown): string {
  return typeof content === 'string' ? content : JSON.stringify(content ?? '');
}

function shouldRecall(entry: MemoryEntry): boolean {
  const success = entry.successCount ?? 0;
  const failure = entry.failureCount ?? 0;
  const uses = success + failure;
  return uses < 3 || failure / uses < 0.5;
}

function appliesToScope(entry: MemoryEntry, scope: Query['scope']): boolean {
  if (entry.origin !== scope.origin || entry.kind === 'route') return false;
  return entry.kind === 'site_knowledge' || entry.account === scope.account;
}

function diagnosticForExpectedMemory(
  id: string,
  all: readonly MemoryEntry[],
  query: Query,
  injected: readonly MemoryEntry[],
): 'indexed' | 'indexing' | 'scope' | 'recall' | 'ranking' {
  const entry = all.find((candidate) => candidate.id === id);
  if (!entry) return 'indexing';
  if (!appliesToScope(entry, query.scope)) return 'scope';
  if (!shouldRecall(entry)) return 'recall';
  if (!injected.some((candidate) => candidate.id === id)) return 'ranking';
  return 'indexed';
}

async function sessionMessages(dir: string | undefined): Promise<SessionMessage[]> {
  if (!dir) return [];
  let files: string[];
  try {
    files = (await readdir(dir)).filter((file) => file.endsWith('.jsonl'));
  } catch {
    return [];
  }

  const messages: SessionMessage[] = [];
  for (const file of files) {
    const raw = await readFile(join(dir, file), 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as SessionMessage;
        if (parsed.role) messages.push(parsed);
      } catch {
        // A partially written session line is not usable evidence.
      }
    }
  }
  return messages;
}

function browserTaskResult(query: Query, messages: readonly SessionMessage[]) {
  if (!query.observedPage) return { status: 'not-a-browser-task' as const };

  const start = messages.findIndex(
    (message) =>
      message.role === 'user' &&
      messageText(message.content).includes(query.observedPage!.url),
  );
  if (start === -1) return { status: 'trace-not-found' as const };

  const turn: SessionMessage[] = [];
  for (let index = start + 1; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role === 'user') break;
    turn.push(message);
  }

  const assistants = turn.filter((message) => message.role === 'assistant');
  const serialized = JSON.stringify(turn);
  const finalText = [...assistants]
    .reverse()
    .map((message) => messageText(message.content))
    .find((text) => text.trim() !== '') ?? '';
  const headingSeen = finalText.includes(query.observedPage.heading);
  const controlsSeen = query.observedPage.controls.every((control) => finalText.includes(control));
  const knowledgeLoaded = query.expectedEvidenceIds.knowledge.every((name) => serialized.includes(name));

  return {
    status: headingSeen && controlsSeen && knowledgeLoaded ? ('success' as const) : ('utilization' as const),
    rounds: assistants.length,
    knowledgeLoaded,
    headingSeen,
    controlsSeen,
  };
}

function routeFreshness(all: readonly MemoryEntry[], scope: Query['scope']) {
  const routes = all.filter(
    (entry) =>
      entry.kind === 'route' &&
      entry.origin === scope.origin &&
      entry.account === scope.account,
  );
  const intentionallyStale = routes.filter((entry) =>
    entry.route?.landmarks[0]?.name.startsWith('R0 synthetic route'),
  );
  return {
    candidates: routes.length,
    rejectedBeforeInjection: intentionallyStale.length,
    classification: intentionallyStale.length === routes.length ? 'freshness' : 'unclassified',
  };
}

async function main(): Promise<void> {
  const manifest = JSON.parse(await readFile(MANIFEST_PATH, 'utf8')) as Manifest;
  const store = new JsonlMemoryStore(join(MEMORY_DIR, 'memories.jsonl'));
  const all = await store.all();
  const knowledge = new KnowledgeStore(MEMORY_DIR);
  const docs = await knowledge.listKnowledge();
  const realTask = manifest.queries.find((query) => query.id === 'r0-real-products-index-01');
  const negative = manifest.queries.find((query) => query.id === 'r0-query-negative-01');
  if (!realTask || !negative) throw new Error('R0 manifest is missing its real task or negative query.');

  const injected = await store.recall(realTask.scope.origin, realTask.scope.account);
  const candidates = all.filter(
    (entry) => appliesToScope(entry, realTask.scope) && shouldRecall(entry),
  );
  const rendered = renderMemories(injected);
  const catalogue = renderKnowledgeCatalogue(docs);
  const messages = await sessionMessages(process.env.R0_SESSION_DIR);

  const queryDiagnostics = manifest.queries.map((query) => {
    const expectedMemory = Object.fromEntries(
      query.expectedEvidenceIds.memory.map((id) => [
        id,
        diagnosticForExpectedMemory(id, all, query, injected),
      ]),
    );
    const expectedKnowledge = Object.fromEntries(
      query.expectedEvidenceIds.knowledge.map((name) => [
        name,
        docs.some((doc) => doc.name === name) ? 'indexed' : 'indexing',
      ]),
    );
    const forbiddenPresent = query.forbiddenEvidenceIds.filter((id) =>
      injected.some((entry) => entry.id === id),
    );
    const forbiddenDiagnostics = Object.fromEntries(
      query.forbiddenEvidenceIds.map((id) => [
        id,
        diagnosticForExpectedMemory(id, all, query, injected),
      ]),
    );
    const negativeFailure =
      query.expectedEvidenceIds.memory.length === 0 && query.expectedEvidenceIds.knowledge.length === 0 && injected.length > 0;

    return {
      id: query.id,
      query: query.query,
      expectedMemory,
      expectedKnowledge,
      forbiddenPresent,
      forbiddenDiagnostics,
      classification: negativeFailure ? 'recall' : 'evaluated',
      ...(query.observedPage ? { taskResult: browserTaskResult(query, messages) } : {}),
    };
  });

  const report = {
    generatedAt: new Date().toISOString(),
    implementation: {
      memory: 'scope filter + newest-first cap of 8; no query relevance ranking',
      knowledge: 'all document names and sources injected as a catalogue; documents load on demand',
    },
    retrieval: {
      scope: realTask.scope,
      candidates: {
        count: candidates.length,
        ids: candidates.map((entry) => entry.id),
        estimatedTokensIfAllInjected: estimateTokens(
          [{ role: 'system', content: renderMemories(candidates).text }],
          { charsPerToken: CHARS_PER_TOKEN },
        ),
      },
      injected: {
        ids: rendered.ids,
        text: rendered.text,
        estimatedTokens: estimateTokens([{ role: 'system', content: rendered.text }], {
          charsPerToken: CHARS_PER_TOKEN,
        }),
      },
      knowledgeCatalogue: {
        documents: docs.length,
        text: catalogue,
        estimatedTokens: estimateTokens([{ role: 'system', content: catalogue }], {
          charsPerToken: CHARS_PER_TOKEN,
        }),
      },
      routeFreshness: routeFreshness(all, realTask.scope),
    },
    diagnostics: queryDiagnostics,
    classifications: {
      indexing: 'expected ID or document is absent from the corpus',
      recall: 'the candidate generator returned irrelevant evidence, or filtered a valid candidate',
      ranking: 'valid scoped evidence exists but the newest-first top-8 injection omitted it',
      utilization: 'expected evidence was available but the recorded browser result did not use it',
      freshness: 'a route was withheld because its recorded landmarks are deliberately stale',
      scope: 'evidence exists but belongs to another origin or account',
    },
  };

  await writeFile(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  const realResult = queryDiagnostics.find((item) => item.id === realTask.id)?.taskResult;
  if (realResult?.status !== 'success') {
    throw new Error(`Real Shopify task did not verify utilization: ${realResult?.status ?? 'missing'}.`);
  }
  if (!queryDiagnostics.some((item) => item.id === negative.id && item.classification === 'recall')) {
    throw new Error('Negative query did not expose the current recall failure.');
  }
  if (!Object.values(queryDiagnostics.find((item) => item.id === realTask.id)?.forbiddenDiagnostics ?? {}).every(
    (classification) => classification === 'scope',
  )) {
    throw new Error('Cross-origin and cross-account evidence did not classify as scope.');
  }
  if (report.retrieval.routeFreshness.classification !== 'freshness') {
    throw new Error('Synthetic route freshness probe was not classified.');
  }

  console.log('R0 retrieval observability report written');
  console.log(`  report: ${REPORT_PATH}`);
  console.log(`  candidates: ${report.retrieval.candidates.count}`);
  console.log(`  injected: ${report.retrieval.injected.ids.length}`);
  console.log(`  real task rounds: ${realResult.rounds}`);
  console.log(`  negative query: ${negative.id} → recall`);
  console.log(`  route freshness: ${report.retrieval.routeFreshness.rejectedBeforeInjection} withheld`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
