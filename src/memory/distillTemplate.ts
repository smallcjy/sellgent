import type { LlmClient } from '../llm/client.js';

/**
 * Turn one successful run into a reusable task template — or decide it is not one.
 *
 * A template adds two layers on top of a route:
 * 1. Field mappings: how user data corresponds to platform fields, including
 *    transformation rules (truncation, multiplication, formatting).
 * 2. Known pitfalls: steps that consistently require retries or attention.
 *
 * The distiller generates a complete markdown document (frontmatter + body)
 * that humans can read and edit. This is human-machine collaboration: the LLM
 * proposes the initial structure from the trajectory, and the user refines it.
 */

export interface TemplateDistillInput {
  /** What the user asked for, verbatim. */
  instruction: string;
  /** The agent's summary from `finish`. */
  summary: string;
  /** Browser command purposes, in order. */
  steps: readonly string[];
  /** Which account and origin this was performed on. */
  account: string;
  origin: string;
  /** Any corrections the user made on confirmation cards. */
  corrections?: readonly string[];
  /**
   * Knowledge documents the agent actually read during the run.
   *
   * The template references these, and only these. Coming from what was read
   * rather than from what exists means a document has to have earned its place
   * by being useful on the run being templated — which is the point of
   * templating after success instead of configuring before it.
   */
  knowledgeUsed?: readonly string[];
}

export type TemplateDistillResult =
  | { keep: true; markdown: string; suggestedName: string }
  | { keep: false; reason: string };

const SYSTEM = `You turn one successful browser-agent run into a reusable task template.

A task template is a markdown document with frontmatter + three sections:

\`\`\`markdown
---
name: <short command name, 2-6 chars, Chinese OK>
goal: <what this accomplishes, one line>
account: <will be filled in>
origin: <will be filled in>
capturedAt: <will be filled in>
---

# 路线

<How to navigate to the target page. 1-3 sentences, natural language, no selectors.>

# 字段映射

<How user data maps to platform fields, with transformation rules. One mapping per line:>

- \`data_field_name\` → Platform Field Name (transformation rule if any)

**Rules, not values.** Write "× 1.15" (a rule), never "= 299" (a specific value). The template stores how to transform data, not the data itself.

# 已知坑

<Steps that consistently need attention or cause errors. Bullet list.>

- <pitfall description>
\`\`\`

Answer with JSON:
{"keep": true, "markdown": "<the complete template>", "suggestedName": "<short name>"}
or
{"keep": false, "reason": "<why not>"}

Guidelines:

**Route section**: Name pages, tabs, sections. Drop data values from this run (no prices, titles, SKUs). "基础信息 in tab1, 规格参数 in tab2" is good. "填写标题字段" alone is not helpful — where is that field?

**Field mappings**: You have the user's instruction (which contains their data) and the steps (what was filled where). Compare them to infer mappings. If the user said "price is 89" and step 15 was "fill 建议零售价 with 102.35", that's \`price\` → 建议零售价 (× 1.15, 保留两位小数). If they said "title: X200 mouse" and step 3 was "fill 商品标题 with X200 mouse (truncated)", that's \`title\` → 商品标题 (截断到 60 字符).

**Known pitfalls**: Only list things that would happen again. "分类选择要到第三级才能保存" is a pitfall. "这次网络慢了" is not.

**Do NOT keep it when**:
- The task was pure browsing with no data input
- Only one or two fields were filled, with no transformations
- The "template" would just be "go to the URL and fill one field" — that's not worth templating

Never include CSS selectors, XPath, element refs like @e5, or hardcoded data values. Use natural language throughout.`;

/**
 * Induce a template from a trajectory.
 *
 * Returns the complete markdown document ready to be written to disk, or
 * declines with a reason. The markdown includes placeholder frontmatter
 * fields (account, origin, capturedAt) that the caller must fill in.
 *
 * Declines on any doubt: a bad template is worse than no template, because
 * the user will invoke it by name and expect it to work.
 */
export async function distillTemplate(
  input: TemplateDistillInput,
  llm: LlmClient,
  signal?: AbortSignal,
): Promise<TemplateDistillResult> {
  if (input.steps.length === 0) {
    return { keep: false, reason: 'nothing was done' };
  }

  let text: string;
  try {
    const userMessage = [
      `The user asked: ${input.instruction}`,
      '',
      'The agent took these steps:',
      ...input.steps.map((s, i) => `${i + 1}. ${s}`),
      '',
      `The agent reported: ${input.summary}`,
    ];

    if (input.corrections && input.corrections.length > 0) {
      userMessage.push('', 'The user made these corrections on confirmation cards:');
      userMessage.push(...input.corrections.map((c) => `- ${c}`));
    }

    if (input.knowledgeUsed && input.knowledgeUsed.length > 0) {
      userMessage.push(
        '',
        'The agent read these knowledge documents during the run:',
        ...input.knowledgeUsed.map((n) => `- ${n}`),
        '',
        'Reference each one as [[name]] on the line of the field mapping or pitfall it governs, ' +
          'and say in your own words what to do with it. Do not paste their contents.',
      );
    }

    const response = await llm.chat(
      [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: userMessage.join('\n') },
      ],
      [],
      { ...(signal ? { signal } : {}) },
    );
    text = response.text?.trim() ?? '';
  } catch {
    return { keep: false, reason: 'the template distiller could not be reached' };
  }

  return parseTemplateVerdict(text, input.account, input.origin);
}

/**
 * Parse the LLM's JSON verdict, fill in frontmatter placeholders, validate
 * structure.
 *
 * Unparseable output or missing sections → decline.
 */
function parseTemplateVerdict(
  raw: string,
  account: string,
  origin: string,
): TemplateDistillResult {
  // Strip fenced block if present
  const json = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const start = json.indexOf('{');
  const end = json.lastIndexOf('}');
  if (start === -1 || end <= start) {
    return { keep: false, reason: 'the template distiller did not answer in JSON' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(json.slice(start, end + 1));
  } catch {
    return { keep: false, reason: 'the template distiller did not answer in JSON' };
  }

  const obj = parsed as {
    keep?: unknown;
    markdown?: unknown;
    suggestedName?: unknown;
    reason?: unknown;
  };

  if (obj.keep !== true) {
    return {
      keep: false,
      reason:
        typeof obj.reason === 'string' && obj.reason.trim() ? obj.reason.trim() : 'not reusable',
    };
  }

  const markdown = typeof obj.markdown === 'string' ? obj.markdown.trim() : '';
  const suggestedName = typeof obj.suggestedName === 'string' ? obj.suggestedName.trim() : '';

  if (!markdown || !suggestedName) {
    return { keep: false, reason: 'the template distiller returned no content' };
  }

  // Validate structure: must have frontmatter + three required sections
  if (!markdown.startsWith('---')) {
    return { keep: false, reason: 'the template has no frontmatter' };
  }

  const requiredSections = ['# 路线', '# 字段映射', '# 已知坑'];
  for (const section of requiredSections) {
    if (!markdown.includes(section)) {
      return {
        keep: false,
        reason: `the template is missing section: ${section}`,
      };
    }
  }

  // Reject if selectors slipped through (same check as route distiller)
  if (/@e\d+|\bdiv\.|\bcss=|xpath=|#[a-z][\w-]*\s*>|\[data-/i.test(markdown)) {
    return { keep: false, reason: 'the template contained element references' };
  }

  // Fill in the actual account, origin, and timestamp in frontmatter
  const filled = fillFrontmatter(markdown, account, origin);

  return { keep: true, markdown: filled, suggestedName };
}

/**
 * Replace placeholder frontmatter fields with actual values.
 *
 * The LLM outputs placeholders because it doesn't know the account/origin.
 * This replaces them with the real values and adds the current timestamp.
 */
function fillFrontmatter(markdown: string, account: string, origin: string): string {
  const now = new Date().toISOString();

  return markdown
    .replace(/^account: .+$/m, `account: ${account}`)
    .replace(/^origin: .+$/m, `origin: ${origin}`)
    .replace(/^capturedAt: .+$/m, `capturedAt: ${now}`);
}
