/**
 * R5-2 success check: at the checked-in R0 target scale, pack a long Shopify
 * observation plus runtime context and all tool schemas under one turn budget;
 * preserve the live heading/controls, inject no catalogue, and let a simple
 * read-only task finish without semantic retrieval.
 */
import { readFile, readdir } from 'node:fs/promises';
import type { ChatCompletionMessageParam, ChatCompletionTool } from 'openai/resources/chat/completions';
import { ContextBudgetError, Session } from '../src/harness/session/session.js';
import { estimateRequestTokens } from '../src/harness/session/tokenEstimate.js';
import { Kernel } from '../src/harness/kernel/loop.js';
import type { MemoryPort } from '../src/harness/memory/port.js';
import { systemPrompt } from '../src/harness/kernel/prompt.js';
import { toolsForCapabilities } from '../src/harness/kernel/tools.js';
import type { LlmClient } from '../src/runtime/llm/client.js';
import { renderEvidencePack, renderEvidencePackVariants, type EvidencePack } from '../src/harness/memory/retrieval/evidencePack.js';

const BUDGET = 20_000;
const SHOPIFY_URL = 'https://admin.shopify.com/store/agent-dev-001/products';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function longShopifyObservation(): string {
  const controls = '导出 | 导入 | 更多操作 | 添加产品 | 全部 | 搜索和筛选 | 显示选项 | 重置视图 | 保存';
  const rows = Array.from({ length: 420 }, (_, index) => (
    `Product row ${index + 1}: title=R0 product ${String(index + 1).padStart(3, '0')}; status=活跃; inventory=${index + 1}`
  )).join('\n');
  return `URL: ${SHOPIFY_URL}\nHeading: 产品\nVisible controls: ${controls}\n${rows}`;
}

function addObservation(session: Session, id: string, content: string): void {
  session.addAssistant({
    role: 'assistant', content: null,
    tool_calls: [{
      id, type: 'function',
      function: { name: 'browser', arguments: JSON.stringify({ command: ['snapshot'], purpose: 'read products' }) },
    }],
  });
  session.addToolResult(id, content);
}

class CaptureLlm implements LlmClient {
  calls = 0;
  messages: ChatCompletionMessageParam[] = [];
  tools: ChatCompletionTool[] = [];

  async chat(messages: ChatCompletionMessageParam[], tools: ChatCompletionTool[]): Promise<any> {
    this.calls++;
    this.messages = messages;
    this.tools = tools;
    return {
      text: 'The page heading is 产品 and the visible product-management controls are listed on the live page.',
      toolCalls: [],
      raw: { role: 'assistant', content: 'The page heading is 产品 and the visible product-management controls are listed on the live page.' },
    };
  }
}

async function main(): Promise<void> {
  const manifest = JSON.parse(await readFile('memory/r0/r0-manifest.json', 'utf8')) as {
    counts: { memories: number; knowledge: number };
  };
  const memoryCount = (await readFile('memory/r0/memories.jsonl', 'utf8')).trim().split(/\n/u).length;
  const knowledgeCount = (await readdir('memory/r0/knowledge')).filter((name) => name.endsWith('.md')).length;
  assert(manifest.counts.memories === 3000 && memoryCount === 3000, 'R0 memory corpus is not at target scale.');
  assert(manifest.counts.knowledge === 300 && knowledgeCount === 300, 'R0 knowledge corpus is not at target scale.');

  const tools = toolsForCapabilities([]);
  const direct = Session.create(systemPrompt());
  for (let index = 0; index < 6; index++) {
    direct.addUser(`Old task ${index + 1}`);
    direct.addAssistant({ role: 'assistant', content: `Old unrelated answer ${index}\n${'x'.repeat(16_000)}` });
  }
  direct.addUser('Inspect the current Shopify products page.');
  addObservation(direct, 'live-products', longShopifyObservation());
  direct.addUser('Tell me the page heading and visible product-management controls. Do not change anything.');
  const packed = direct.packForLlm(
    { budget: BUDGET, minKeepTurns: 2, charsPerToken: 4 },
    {
      tools,
      standingPreference: 'Use the current Shopify page as the source of truth. Keep this task read-only.',
      route: 'A route passed live validation; it contains no page body and is optional context.',
      capabilityPrompts: [],
    },
  );
  const packedText = packed.messages.map((message) => String(message.content ?? '')).join('\n');
  assert(packed.diagnostics.tokens.total <= BUDGET, 'Unified request exceeded the turn budget.');
  assert(estimateRequestTokens(packed.messages, packed.tools, { charsPerToken: 4 }) === packed.diagnostics.tokens.total, 'Budget diagnostics do not match the outgoing request.');
  assert(packed.diagnostics.latestObservationPreserved, 'Latest Shopify observation was not preserved.');
  assert(packedText.includes('Heading: 产品') && packedText.includes('添加产品'), 'Live heading or controls were lost.');
  assert(!packedText.includes('Knowledge documents available'), 'A complete knowledge catalogue entered the request.');
  assert(packed.diagnostics.dropped.some((item) => item.kind === 'older_turn'), 'Older history was not evicted under pressure.');

  const evidencePack: EvidencePack = {
    status: 'reliable_evidence', rounds: 1, conflicts: [], items: [
      {
        evidenceId: 'knowledge:first', kind: 'knowledge', source: 'fixture://first', contentHash: 'a',
        retrievalRound: 1, retrievalRounds: [1], body: `FIRST-START\n${'a'.repeat(6_000)}\nFIRST-END`,
        sourceEvidenceIds: ['knowledge:first'], sourceContentHashes: ['a'],
      },
      {
        evidenceId: 'knowledge:second', kind: 'knowledge', source: 'fixture://second', contentHash: 'b',
        retrievalRound: 1, retrievalRounds: [1], body: `SECOND-START\n${'b'.repeat(6_000)}\nSECOND-END`,
        sourceEvidenceIds: ['knowledge:second'], sourceContentHashes: ['b'],
      },
    ],
  };
  const evidenceSession = Session.create('Safe browser agent.');
  evidenceSession.addUser('Find the exact rule.');
  evidenceSession.addAssistant({
    role: 'assistant', content: null,
    tool_calls: [{ id: 'evidence-call', type: 'function', function: { name: 'retrieve_evidence', arguments: '{"query":"rule"}' } }],
  });
  evidenceSession.addToolResult('evidence-call', renderEvidencePack(evidencePack));
  const evidencePacked = evidenceSession.packForLlm(
    { budget: 5_500, minKeepTurns: 1, charsPerToken: 4 },
    { tools, toolResults: new Map([['evidence-call', { category: 'evidence', variants: renderEvidencePackVariants(evidencePack) }]]) },
  );
  const evidenceText = evidencePacked.messages.map((message) => String(message.content ?? '')).join('\n');
  assert(evidenceText.includes('FIRST-START') && evidenceText.includes('FIRST-END'), 'A selected evidence item was cut through its body.');
  assert(!evidenceText.includes('SECOND-START'), 'Evidence packing did not drop a whole lower-priority item.');

  let templateRefused = false;
  try {
    direct.packForLlm(
      { budget: BUDGET, minKeepTurns: 2, charsPerToken: 4 },
      { tools, template: `Explicit template\n${'t'.repeat(30_000)}` },
    );
  } catch (error) {
    templateRefused = error instanceof ContextBudgetError;
  }
  assert(templateRefused, 'An oversized explicit template was silently truncated or omitted.');

  let retrievalCalls = 0;
  let catalogueCalls = 0;
  const memory = {
    recallForCurrentPage: async () => '',
    retrieveEvidence: async () => {
      retrievalCalls++;
      return { pack: { status: 'no_reliable_evidence', rounds: 1, items: [], conflicts: [] }, knowledgeNames: [] };
    },
    knowledgeCatalogue: async () => {
      catalogueCalls++;
      return 'Knowledge documents available: SHOULD-NOT-APPEAR';
    },
    observeCorrection: () => {},
  } as MemoryPort & { knowledgeCatalogue(): Promise<string> };
  const llm = new CaptureLlm();
  const live = Session.create(systemPrompt());
  live.addUser('The browser is already on the products page.');
  addObservation(live, 'live-kernel-products', longShopifyObservation());
  const kernel = new Kernel({
    llm,
    channel: {} as never,
    gate: {} as never,
    perception: { currentUrl: async () => SHOPIFY_URL } as never,
    sessionStore: {
      exists: async () => false, load: async () => null, append: async () => {}, archive: async () => {},
      list: async () => [], loadById: async () => null, create: async () => ({ id: 'r5-context' }),
    },
    log: {} as never,
    ui: { onTextDelta: () => {}, onProgress: () => {}, onNotice: () => {} },
    maxRounds: 4,
    budget: BUDGET,
    minKeepTurns: 2,
    charsPerToken: 4,
    memory,
  });
  const result = await kernel.runTurn(live, 'Tell me the page heading and visible product-management controls. Do not change anything.');
  const requestText = llm.messages.map((message) => String(message.content ?? '')).join('\n');
  assert(result.stopReason === 'done' && result.rounds === 1, 'Simple read-only task gained an extra model round.');
  assert(retrievalCalls === 0, 'Simple task triggered retrieve_evidence.');
  assert(catalogueCalls === 0 && !requestText.includes('SHOULD-NOT-APPEAR'), 'Kernel still fetched or injected the complete catalogue.');
  assert(requestText.includes('Heading: 产品') && requestText.includes('添加产品'), 'Kernel request lost the latest live page facts.');
  assert(estimateRequestTokens(llm.messages, llm.tools, { charsPerToken: 4 }) <= BUDGET, 'Kernel sent an over-budget request.');

  console.log(JSON.stringify({
    corpus: { memories: memoryCount, knowledge: knowledgeCount },
    budget: BUDGET,
    tokens: packed.diagnostics.tokens,
    dropped: packed.diagnostics.dropped,
    latestObservationPreserved: packed.diagnostics.latestObservationPreserved,
    knowledgeCatalogueInjected: packed.diagnostics.knowledgeCatalogueInjected,
    simpleTask: { rounds: result.rounds, retrievalCalls, catalogueCalls },
    completeEvidenceItems: evidencePacked.diagnostics.tokens.evidence > 0,
    oversizedTemplateRefused: templateRefused,
  }));
}

await main();
