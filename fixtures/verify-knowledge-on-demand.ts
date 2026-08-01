/**
 * Knowledge loaded on demand, with no template in play.
 *
 * Success check:
 *   With documents on disk and no template invoked, the catalogue lists every
 *   one by name and source and carries no bodies; `loadKnowledge` returns the
 *   body for a name in the catalogue, refuses a name that is not there while
 *   naming what is, and refuses once the turn's cumulative reads pass the cap.
 *
 * The cumulative cap is the part worth pinning. The template path caps one
 * invocation, which is enough when references are declared up front; reading on
 * demand can happen five times in a row, and a per-read ceiling would let each
 * one pass while the turn as a whole walks past the budget.
 *
 * Run: npx tsx fixtures/verify-knowledge-on-demand.ts
 */

import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TemplateStore } from '../src/memory/templateStore.js';
import { renderKnowledgeCatalogue, renderLoadedKnowledge } from '../src/memory/inject.js';

const PRICING = `---
source: 公司定价手册 v3 / 2026-07 财务确认
---

# 阶梯折扣

成本 50-200 元：加价率 45%
`;

const CATEGORY = `---
source: 运营组 2026-06 整理
---

# 类目

家居用品挂在「日用百货」下面。
`;

async function main(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'sellgent-ondemand-'));
  const store = new TemplateStore(dir);
  const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];

  await mkdir(join(dir, 'knowledge'), { recursive: true });
  await writeFile(join(dir, 'knowledge', '定价知识.md'), PRICING, 'utf8');
  await writeFile(join(dir, 'knowledge', '类目规范.md'), CATEGORY, 'utf8');
  // No `source:` — must not appear in the catalogue at all.
  await writeFile(join(dir, 'knowledge', '半成品.md'), '# 没有 frontmatter\n', 'utf8');

  // ── Catalogue ─────────────────────────────────────────────────────────────

  const listed = await store.listKnowledge();
  const catalogue = renderKnowledgeCatalogue(listed);

  checks.push({
    name: 'Catalogue lists every usable document',
    pass: catalogue.includes('定价知识') && catalogue.includes('类目规范'),
  });

  checks.push({
    name: 'A document with no source is left out',
    pass: !catalogue.includes('半成品'),
  });

  checks.push({
    name: 'Catalogue carries sources and dates',
    pass: catalogue.includes('公司定价手册 v3') && /last changed \d{4}-\d{2}-\d{2}/.test(catalogue),
  });

  checks.push({
    name: 'Catalogue carries no document bodies',
    pass: !catalogue.includes('加价率 45%') && !catalogue.includes('日用百货'),
  });

  checks.push({
    name: 'Catalogue is small enough to repeat every round',
    pass: catalogue.length < 1200,
    detail: `${catalogue.length} chars`,
  });

  checks.push({
    name: 'No documents → nothing said about documents',
    pass: renderKnowledgeCatalogue([]) === '',
  });

  // ── Loading one ───────────────────────────────────────────────────────────

  const doc = await store.readKnowledge('定价知识');
  const rendered = doc ? renderLoadedKnowledge(doc) : '';

  checks.push({
    name: 'Loading a document returns its body',
    pass: rendered.includes('加价率 45%'),
  });

  checks.push({
    name: 'Loaded document is framed as grounds, not steps',
    pass:
      rendered.includes('what to decide by') &&
      rendered.includes('removes no confirmation') &&
      rendered.includes('believe the page'),
  });

  checks.push({
    name: 'Loaded document carries its own freshness',
    pass: rendered.includes('公司定价手册 v3') && /last changed \d{4}-\d{2}-\d{2}/.test(rendered),
  });

  checks.push({
    name: 'A name not in the catalogue does not resolve',
    pass: (await store.readKnowledge('不存在')) === undefined,
  });

  checks.push({
    name: 'A document with no source does not resolve either',
    pass: (await store.readKnowledge('半成品')) === undefined,
  });

  // ── Cumulative cap ────────────────────────────────────────────────────────
  //
  // Exercised through MemoryService, which is what owns the running total.

  const { MemoryService } = await import('../src/memory/memoryPort.js');
  const budget = 24000; // cap = 2400 tokens

  await writeFile(
    join(dir, 'knowledge', '大文档甲.md'),
    `---\nsource: bulk a\n---\n\n${'长'.repeat(6000)}`,
    'utf8',
  );
  await writeFile(
    join(dir, 'knowledge', '大文档乙.md'),
    `---\nsource: bulk b\n---\n\n${'长'.repeat(6000)}`,
    'utf8',
  );

  const service = new MemoryService({
    store: { recall: async () => [], remember: async () => {}, markOutcome: async () => {} } as never,
    templateStore: store,
    memoryDir: dir,
    budget,
    charsPerToken: 4,
    perception: {} as never,
    llm: {} as never,
    account: 'test',
  });

  const first = await service.loadKnowledge('大文档甲', []);
  checks.push({
    name: 'First large document fits under the cap',
    pass: first.ok === true,
    detail: first.ok === false ? first.reason : undefined,
  });

  const second = await service.loadKnowledge('大文档乙', ['大文档甲']);
  checks.push({
    name: 'Second one is refused on the cumulative total',
    pass: second.ok === false,
    detail: second.ok === false ? second.reason.slice(0, 90) : 'was allowed',
  });

  const reread = await service.loadKnowledge('大文档甲', ['大文档甲']);
  checks.push({
    name: 'Re-reading what is already in context is not charged again',
    pass: reread.ok === true,
    detail: reread.ok === false ? reread.reason.slice(0, 90) : undefined,
  });

  // What the model actually did on the first real run: copied the whole
  // catalogue line into the name.
  const wholeLine = await service.loadKnowledge(
    '定价知识 — from 公司定价手册 v3 / 2026-07 财务确认, last changed 2026-08-01',
    [],
  );
  checks.push({
    name: 'A whole catalogue line still resolves to the document',
    pass: wholeLine.ok === true && wholeLine.text.includes('加价率 45%'),
    detail: wholeLine.ok === false ? wholeLine.reason.slice(0, 90) : undefined,
  });

  const unknown = await service.loadKnowledge('没这份', []);
  checks.push({
    name: 'Unknown name refuses and names what is available',
    pass: unknown.ok === false && unknown.reason.includes('定价知识'),
    detail: unknown.ok === false ? unknown.reason.slice(0, 90) : undefined,
  });

  // ── Summary ───────────────────────────────────────────────────────────────

  const passed = checks.filter((c) => c.pass).length;
  console.log('Knowledge on demand\n');
  for (const c of checks) {
    console.log(`  ${c.pass ? '✓' : '✗'} ${c.name}${c.detail ? ` — ${c.detail}` : ''}`);
  }
  console.log(`\n${passed}/${checks.length} checks passed`);

  await rm(dir, { recursive: true, force: true });
  if (passed < checks.length) process.exit(1);
}

main();
