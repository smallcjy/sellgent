/**
 * R2-3 evidence-boundary trace.
 *
 * Proves retrieval consumes contextual index text while the model renderer can
 * receive only original bodies and provenance. The explicit full-document
 * compatibility path remains unchanged.
 */
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { KnowledgeStore } from '../src/harness/memory/knowledge/knowledgeStore.js';
import { renderKnowledgeEvidence, renderLoadedKnowledge } from '../src/harness/memory/knowledge/render.js';

const sourceKnowledge = resolve(process.cwd(), 'memory', 'knowledge');
const targetName = '定价器知识文档';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const root = await mkdtemp(join(tmpdir(), 'sellgent-r2-evidence-'));
try {
  await cp(sourceKnowledge, join(root, 'knowledge'), { recursive: true });
  const store = new KnowledgeStore(root, join(root, 'memory.sqlite'));
  const indexed = await store.listKnowledgeRetrievalChunks();
  assert(indexed.length === 15, 'The real knowledge document did not expose every retrieval chunk.');
  assert(
    indexed.every((chunk) =>
      chunk.indexText.startsWith(`Document: ${targetName}`) &&
      chunk.headingPath.length > 0 && !('body' in chunk),
    ),
    'Retrieval input lacks contextual text or leaks a model-ready body field.',
  );

  const stepTwo = indexed.find((chunk) => chunk.headingPath.at(-1)?.includes('步骤 2：产品成本计算结果'));
  const firstRates = indexed.find((chunk) => chunk.headingPath.at(-1) === '第一组');
  assert(stepTwo && firstRates, 'The trace could not select target evidence chunks.');

  const evidence = await store.readKnowledgeEvidence([firstRates.id, 'missing-chunk', stepTwo.id, firstRates.id]);
  assert(evidence.length === 2, 'Evidence read did not deduplicate or skip an unknown chunk.');
  assert(evidence[0].id === firstRates.id && evidence[1].id === stepTwo.id, 'Evidence read lost retrieval ranking order.');
  assert(
    evidence.every((chunk) =>
      chunk.body.length > 0 && chunk.source.length > 0 && chunk.headingPath.length > 0 &&
      !('indexText' in chunk) && !('contextBefore' in chunk) && !('contextAfter' in chunk),
    ),
    'Model evidence leaked retrieval-only fields.',
  );

  const rendered = renderKnowledgeEvidence(evidence);
  assert(rendered.includes('### 定价器知识文档 — 定价器知识文档 > 三、国家物流资费 > 第一组'), 'Rendered evidence lost heading provenance.');
  assert(rendered.includes('产品成本 = ROUND((配送费'), 'Rendered evidence lost original formula text.');
  assert(!rendered.includes('Document: 定价器知识文档'), 'Contextual retrieval prefix leaked into model evidence.');

  const wholeDocument = await store.readKnowledge(targetName);
  assert(wholeDocument?.body.includes('## 六、注意事项'), 'Exact-name full-document compatibility read changed.');
  assert(renderLoadedKnowledge(wholeDocument ?? { name: '', source: '', lastChanged: '', body: '' }).includes('## 六、注意事项'), 'Existing knowledge renderer regressed.');

  console.log(JSON.stringify({
    indexed: indexed.length,
    evidence: evidence.map((chunk) => ({ id: chunk.id, headingPath: chunk.headingPath })),
    exactNameCompatibility: true,
    prefixInjected: false,
  }));
} finally {
  await rm(root, { recursive: true, force: true });
}
