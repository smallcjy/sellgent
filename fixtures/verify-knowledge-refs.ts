/**
 * Knowledge document references in task templates.
 *
 * Success check:
 *   A template whose body says `按 [[定价知识]] 的「阶梯折扣」一节算` renders with
 *   the reference left in place, the document appended as its own section, and
 *   the document loaded exactly once no matter how many times it is referenced.
 *   Then: rename the document → the invocation is refused before the browser
 *   moves, naming what is missing. Then: oversize document → refused, with the
 *   actual numbers.
 *
 * The two refusals are the point. Both conditions are decidable at load time,
 * before anything on the page has been touched, so the cost of refusing is
 * zero — and continuing means the model invents a discount ladder and applies
 * it to a real account.
 *
 * Run: npx tsx fixtures/verify-knowledge-refs.ts
 */

import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TemplateStore } from '../src/memory/templateStore.js';
import { renderTemplate } from '../src/memory/inject.js';

const TEMPLATE = `---
name: 调价
goal: 按定价规则调整商品售价
account: test-account
origin: https://example.com
capturedAt: 2026-08-01T12:00:00Z
---

# 路线

商品管理 → 商品列表 → 编辑

# 字段映射

- \`cost\` → 不填，只用来算价
- \`price_cny\` → 建议零售价：按 [[定价知识]] 的「阶梯折扣」一节，
  用 cost 和 channel 算出最终价再填。算不出来就停下来问我，不要自己估。

# 已知坑

- [[定价知识]] 里的佣金比例只适用于自营店，代销店走另一套，遇到代销先问我
`;

const KNOWLEDGE = `---
source: 公司定价手册 v3 / 2026-07 财务确认
---

# 阶梯折扣

成本 0-50 元：加价率 60%
成本 50-200 元：加价率 45%
成本 200 元以上：加价率 30%

# 佣金

自营店佣金 5%，计入售价。
`;

async function main(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'sellgent-knowledge-'));
  const account = 'test-account';
  const store = new TemplateStore(dir);
  const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];

  await store.write(account, '调价', TEMPLATE);
  await mkdir(join(dir, 'knowledge'), { recursive: true });
  await writeFile(join(dir, 'knowledge', '定价知识.md'), KNOWLEDGE, 'utf8');

  const data = { cost: 80, channel: '自营' };

  // ── 1. Resolves, renders, and keeps the instruction in place ──────────────

  const template = await store.read(account, '调价');
  if (!template) {
    console.log('✗ could not read the template back\n');
    process.exit(1);
  }

  const result = await renderTemplate(template, data, { baseDir: dir, budget: 24000, charsPerToken: 4 });

  checks.push({
    name: 'Resolves and renders (no refusal)',
    pass: result.ok === true,
    detail: result.ok ? undefined : result.reason,
  });

  if (result.ok) {
    const text = result.text;

    checks.push({
      name: 'The [[reference]] stays in place, unexpanded',
      pass: text.includes('按 [[定价知识]] 的「阶梯折扣」一节'),
    });

    checks.push({
      name: "The user's instruction survives next to it",
      pass: text.includes('算不出来就停下来问我，不要自己估'),
    });

    checks.push({
      name: 'The document body is appended as its own section',
      pass: text.includes('成本 50-200 元：加价率 45%') && text.includes('Referenced knowledge'),
    });

    checks.push({
      name: 'Source line is carried through',
      pass: text.includes('公司定价手册 v3'),
    });

    checks.push({
      name: 'Last-changed comes from mtime, not a hand-typed field',
      pass: /last changed \d{4}-\d{2}-\d{2}/.test(text),
    });

    // Referenced twice (field mapping + pitfalls), must appear once.
    const bodyCount = text.split('成本 50-200 元：加价率 45%').length - 1;
    checks.push({
      name: 'Referenced twice, loaded and injected once',
      pass: bodyCount === 1,
      detail: `body appears ${bodyCount}×`,
    });

    checks.push({
      name: 'Framed as grounds for judgement, not as steps',
      pass: text.includes('what to decide by') && text.includes('removes a confirmation'),
    });
  }

  // ── 2. Missing document → refuse before the browser moves ─────────────────

  const missing = await renderTemplate(
    { ...template, content: template.content.replace(/定价知识/g, '不存在的文档') },
    data,
    { baseDir: dir, budget: 24000, charsPerToken: 4 },
  );

  checks.push({
    name: 'Missing document refuses the invocation',
    pass: missing.ok === false,
  });

  checks.push({
    name: 'The refusal names the document and where to put it',
    pass:
      missing.ok === false &&
      missing.reason.includes('不存在的文档') &&
      missing.reason.includes('knowledge'),
    detail: missing.ok === false ? missing.reason : undefined,
  });

  // ── 3. Oversize document → refuse, with the numbers ───────────────────────

  const budget = 24000;
  // 10% of 24000 tokens ≈ 2400 tokens ≈ 7200 chars before padding. Go well past.
  await writeFile(
    join(dir, 'knowledge', '大文档.md'),
    `---\nsource: oversize\n---\n\n${'长'.repeat(40000)}`,
    'utf8',
  );

  const oversize = await renderTemplate(
    { ...template, content: template.content.replace(/定价知识/g, '大文档') },
    data,
    { baseDir: dir, budget, charsPerToken: 4 },
  );

  checks.push({
    name: 'Oversize document refuses the invocation',
    pass: oversize.ok === false,
  });

  checks.push({
    name: 'The refusal reports actual tokens against the cap',
    pass: oversize.ok === false && /\d+ tokens/.test(oversize.reason),
    detail: oversize.ok === false ? oversize.reason : undefined,
  });

  // ── 4. A template with no references still works ──────────────────────────

  const plain = await renderTemplate(
    { ...template, content: template.content.replace(/\[\[定价知识\]\]/g, '定价规则') },
    data,
    { baseDir: dir, budget: 24000, charsPerToken: 4 },
  );

  checks.push({
    name: 'A template with no references is unaffected',
    pass: plain.ok === true && !plain.text.includes('Referenced knowledge'),
  });

  // ── Summary ───────────────────────────────────────────────────────────────

  const passed = checks.filter((c) => c.pass).length;
  console.log('Knowledge reference verification\n');
  for (const check of checks) {
    const icon = check.pass ? '✓' : '✗';
    const detail = check.detail ? ` — ${check.detail}` : '';
    console.log(`  ${icon} ${check.name}${detail}`);
  }
  console.log(`\n${passed}/${checks.length} checks passed`);

  await rm(dir, { recursive: true, force: true });
  if (passed < checks.length) process.exit(1);
}

main();
