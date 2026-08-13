/**
 * R2-1 structural chunking trace.
 *
 * Success check: the real long knowledge document keeps its formula, table,
 * and short sections whole while a deliberately long list obeys the hard cap
 * with overlap. No SQLite rows are written in this R2-1-only trace.
 */
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  KNOWLEDGE_CHUNK_HARD_MAX_TOKENS,
  chunkKnowledgeDocument,
} from '../src/harness/memory/knowledge/chunking.js';
import { KnowledgeStore } from '../src/harness/memory/knowledge/knowledgeStore.js';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const store = new KnowledgeStore(join(root, 'memory'));
const real = await store.readKnowledge('定价器知识文档');
assert(real, 'The real long knowledge document is unavailable.');
const realChunks = chunkKnowledgeDocument(real);

assert(realChunks.length > 1, 'The real long document did not split into semantic chunks.');
assert(
  realChunks.every((chunk) => chunk.estimatedTokens <= KNOWLEDGE_CHUNK_HARD_MAX_TOKENS),
  'A real-document chunk exceeded the hard token cap.',
);
assert(
  realChunks.every((chunk) => !chunk.body.startsWith('Document: ')),
  'Contextual prefix leaked into model-facing body text.',
);
assert(
  realChunks.every((chunk) => chunk.indexText.includes(`Document: ${real.name}`) && chunk.indexText.endsWith(chunk.body)),
  'Index text did not preserve the contextual prefix / original-body split.',
);

const stepTwo = realChunks.filter((chunk) => chunk.headingPath.at(-1)?.includes('步骤 2：产品成本计算结果'));
assert(stepTwo.length === 1, 'Step 2 should remain one complete semantic chunk.');
assert(stepTwo[0].body.includes('产品成本 = ROUND((配送费'), 'Step 2 formula was cut away from its heading.');

const firstRates = realChunks.filter((chunk) => chunk.headingPath.at(-1) === '第一组');
assert(firstRates.length === 1, 'The short first-rate table should not be artificially filled or split.');
assert(
  firstRates[0].body.includes('俄罗斯') && firstRates[0].body.includes('新加坡'),
  'The first-rate table was cut through the middle.',
);

assert(realChunks[0].contextBefore === '', 'The first chunk unexpectedly has preceding context.');
assert(realChunks.at(-1)?.contextAfter === '', 'The final chunk unexpectedly has following context.');
assert(
  realChunks.slice(1, -1).every((chunk) => chunk.contextBefore.length > 0 && chunk.contextAfter.length > 0),
  'Interior chunks are missing adjacent context.',
);

const longList = {
  name: 'long-list-trace',
  source: 'trace fixture',
  lastChanged: '2026-08-09',
  body: [
    '# Long list trace',
    '',
    '## Rules',
    '',
    ...Array.from(
      { length: 48 },
      (_, index) => `- item-${String(index + 1).padStart(2, '0')}: 保持这个完整列表项，不要从语义中间切断。`,
    ),
  ].join('\n'),
};
const listChunks = chunkKnowledgeDocument(longList);
assert(listChunks.length > 1, 'The deliberately long list did not split.');
assert(
  listChunks.every((chunk) => chunk.estimatedTokens <= KNOWLEDGE_CHUNK_HARD_MAX_TOKENS),
  'A long-list chunk exceeded the hard token cap.',
);
const occurrences = new Map<string, number>();
for (const chunk of listChunks) {
  for (const item of chunk.body.match(/item-\d+/g) ?? []) {
    occurrences.set(item, (occurrences.get(item) ?? 0) + 1);
  }
}
assert([...occurrences.values()].some((count) => count > 1), 'Long-list chunks have no semantic overlap.');

const longParagraph = {
  name: 'long-paragraph-trace',
  source: 'trace fixture',
  lastChanged: '2026-08-09',
  body: `# Long paragraph trace\n\n## Rules\n\n${Array.from(
    { length: 80 },
    (_, index) => `sentence-${String(index + 1).padStart(2, '0')}：这个完整句子用于验证超长段落只能在句子边界切分。`,
  ).join(' ')}`,
};
const paragraphChunks = chunkKnowledgeDocument(longParagraph);
assert(paragraphChunks.length > 1, 'The deliberately long paragraph did not split.');
assert(
  paragraphChunks.every((chunk) => chunk.estimatedTokens <= KNOWLEDGE_CHUNK_HARD_MAX_TOKENS),
  'A long-paragraph chunk exceeded the hard token cap.',
);
const sentenceOccurrences = new Map<string, number>();
for (const chunk of paragraphChunks) {
  for (const sentence of chunk.body.match(/sentence-\d+/g) ?? []) {
    sentenceOccurrences.set(sentence, (sentenceOccurrences.get(sentence) ?? 0) + 1);
  }
}
assert(
  [...sentenceOccurrences.values()].some((count) => count > 1),
  'Long-paragraph chunks have no sentence-level overlap.',
);

const sourceBytes = (await readFile(join(root, 'memory', 'knowledge', '定价器知识文档.md'))).byteLength;
console.log(JSON.stringify({
  sourceBytes,
  realChunks: realChunks.length,
  stepTwoChunks: stepTwo.length,
  firstRateChunks: firstRates.length,
  longListChunks: listChunks.length,
  overlapItems: [...occurrences.values()].filter((count) => count > 1).length,
  longParagraphChunks: paragraphChunks.length,
  overlapSentences: [...sentenceOccurrences.values()].filter((count) => count > 1).length,
  hardMax: KNOWLEDGE_CHUNK_HARD_MAX_TOKENS,
}));
