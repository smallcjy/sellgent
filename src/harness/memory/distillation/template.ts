import type { LlmClient } from '../../../runtime/llm/client.js';
import { parseFrontmatter } from '../knowledge/templateStore.js';

/**
 * Turn a teaching session into a reusable task template — or decide it is not one.
 *
 * A template adds two layers on top of a route:
 * 1. Field mappings: how user data corresponds to platform fields, including
 *    transformation rules (truncation, multiplication, formatting).
 * 2. Known pitfalls: steps that consistently require retries or attention.
 *
 * The distiller generates a complete markdown document (frontmatter + body)
 * that humans can read and edit. This is human-machine collaboration: the LLM
 * proposes the initial structure from the session, and the user refines it.
 *
 * The input is a whole session, not one run
 * -----------------------------------------
 * Teaching a workflow takes twenty turns, not one. This used to be handed the
 * last successful run's step list, which on a real teaching session meant 10
 * steps out of 124 — the last thing the user happened to say rather than the
 * lesson. So it now reads the compressed session transcript (see
 * `transcript.ts`) and picks out the workflow itself.
 *
 * That moves one judgement here: which stretch of a session is the workflow.
 * The session legitimately contains greetings, permission fiddling, and dead
 * ends, and no code can tell those from the lesson. Asking the user to bracket
 * it would mean remembering to start recording before they knew they were
 * teaching, which is the one thing a reluctant user will not do.
 */

export interface TemplateDistillInput {
  /**
   * The whole session, compressed: what the user said, what was attempted,
   * what came back. From `compressTranscript`.
   */
  transcript: string;
  /** Which account and origin this was performed on. */
  account: string;
  origin: string;
  /**
   * Knowledge documents the agent actually read during the session.
   *
   * The template references these, and only these. Coming from what was read
   * rather than from what exists means a document has to have earned its place
   * by being useful on the session being templated — which is the point of
   * templating after success instead of configuring before it.
   */
  knowledgeUsed?: readonly string[];
  /** Capability ids recorded by the kernel when operations were dispatched. */
  capabilitiesUsed?: readonly string[];
}

export type TemplateDistillResult =
  | { keep: true; markdown: string; suggestedName: string; stages: string[] }
  | { keep: false; reason: string };

/**
 * The stage headings in a template's route section.
 *
 * Used to show the user what was recognised before they commit to a name. A
 * template distilled from twenty turns is too long to read at the prompt, but
 * its stage list is exactly the summary that tells them whether the whole
 * lesson made it in or only the tail of it — which is the failure this feature
 * exists to fix, so it is the thing worth showing.
 *
 * Returns [] for a single-stage template. That is legitimate, not an error.
 */
export function templateStages(markdown: string): string[] {
  const stages: string[] = [];
  const pattern = /^##\s+(.+)$/gm;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(markdown)) !== null) {
    stages.push(match[1]!.trim());
  }
  return stages;
}

const SYSTEM = `You turn a browser-agent teaching session into a reusable task template.

You are given a whole session, compressed. \`[USER]\` lines are what the user
typed, verbatim — this is the teaching, and it is the most reliable thing you
have. \`·\` lines are actions the agent attempted, with the verb in brackets.
\`→\` lines are what came back, including errors.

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

## 阶段 1 — <what this stage accomplishes>

<Where to go and what to do, natural language, no selectors. As many lines as
the stage actually needs.>

## 阶段 2 — <...>

<...>

# 字段映射

<How user data maps to platform fields, with transformation rules. One mapping per line:>

- \`data_field_name\` → Platform Field Name (transformation rule if any)

**Rules, not values.** Write "× 1.15" (a rule), never "= 299" (a specific value). The template stores how to transform data, not the data itself.

# 已知坑

<Steps that consistently need attention or cause errors. Bullet list, each
attributed to the stage it belongs to.>

- 阶段 N: <pitfall description>
\`\`\`

Answer with JSON:
{"keep": true, "markdown": "<the complete template>", "suggestedName": "<short name>"}
or
{"keep": false, "reason": "<why not>"}

Guidelines:

**Find the workflow first.** A session is not all one task. It usually opens
with a greeting, some navigation, and permission or setup fiddling, and it may
end with unrelated chatter. It can also contain an attempt that was abandoned.
Identify the one coherent workflow the user was teaching and build the template
from that. Ignore the rest — do not mention it, and do not apologise for it.

**Stages.** Break the route into the stages the user themselves worked in. The
\`[USER]\` lines are the seam: each time they say "第二步是…" / "接下来填…" /
"现在开始…", that is a new stage. Name each stage for what it accomplishes, not
for the mechanics. Use as many stages as the work has — a long workflow is the
normal case, and cramming twenty steps into one paragraph makes the template
unusable for the person who has to edit it later. A genuinely single-stage task
may have one stage; do not invent stages that were not taught.

**Route content**: Name pages, tabs, sections, and the order things must happen
in. Drop data values from this session (no prices, titles, SKUs). "基础信息 in
tab1, 规格参数 in tab2" is good. "填写标题字段" alone is not helpful — where is
that field? When the user explained *why* ("选择与sku实际情况无关" — the colour
choice is arbitrary), keep that: it is the part that stops a future run from
agonising over a decision that does not matter.

**Repetition.** When the same stage was carried out once per row or per item,
say so once — "对每个 SKU 重复阶段 1" — rather than writing out each row. Do
not hardcode how many there were; the next run will have a different number.

**Field mappings**: The user's data is in their \`[USER]\` lines and what was
done with it is in the \`·\` lines. Compare them to infer mappings. If the user
said "price is 89" and an action was "填写建议零售价 102.35", that is
\`price\` → 建议零售价 (× 1.15, 保留两位小数). A field the user supplied but
that was never typed into the page still belongs here — say what it feeds
instead ("只用来算价，不直接填").

**Known pitfalls**: This is what the failures in the transcript are for. Mine
them:
- An action repeated two or three times before it took — say what finally
  worked and what did not. Repeated \`click\` on the same target, with the
  agent re-reading the page in between, is the clearest signal there is.
- Anything the user had to correct mid-session ("将第二行的清空再填写正确的值")
  is a pitfall they already paid for once.

Only list things that would happen again. "分类选择要到第三级才能保存" is a
pitfall. "这次网络慢了" is not.

**Never write a "take a fresh snapshot" pitfall, and never write a pitfall
about element references at all.** Lines like "@e183 is no longer the element
you selected" are in the transcript, and the obvious lesson to draw from them
is the wrong one. Measured: a reference survives the page mutating underneath
it — rows inserted above it, values read off it — and what actually
invalidates it is **taking another snapshot**, which renumbers every reference
against document order. So a pitfall that says "重新取引用" or "每行填完要重新
获取快照" instructs the next run to perform the one operation that causes the
failure it is warning about, and it costs a full page read per row on top.

Reference handling is the runtime's job, not the template's. It refuses a
write whose target moved, and it batches writes so they land inside one
reference window. A template that legislates about references overrides
machinery that is measured; say nothing about them and it works.

What *is* worth recording from those lines is the page behaviour underneath:
"选颜色后页面会插入新的一行" is a fact about the site and belongs in the route.
"所以要重新取引用" is a conclusion about our plumbing and does not.

**Do NOT keep it when**:
- The session was pure browsing with no data input
- Only one or two fields were filled, with no transformations
- The "template" would just be "go to the URL and fill one field" — that's not worth templating

Never include CSS selectors, XPath, element refs like @e5, or hardcoded data values. Use natural language throughout.

Do not write a \`capabilities:\` frontmatter field. The runtime derives that field
only from Capability operations it actually dispatched during the taught session.`;

/**
 * Induce a template from a teaching session.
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
  if (!input.transcript.trim()) {
    return { keep: false, reason: 'nothing was done' };
  }

  let text: string;
  try {
    const userMessage = [
      'Here is the session, compressed:',
      '',
      input.transcript,
    ];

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

  return parseTemplateVerdict(text, input.account, input.origin, input.capabilitiesUsed ?? []);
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
  capabilitiesUsed: readonly string[],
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
  const filled = fillFrontmatter(markdown, account, origin, capabilitiesUsed);

  // Read it back the way the store will. Everything above checks the document
  // the model produced; this checks the document we are about to save, through
  // the same parser that has to load it later. A template that saves but cannot
  // be read is the worst outcome available here — the user is told it worked,
  // names it, and it answers "there is no template called that".
  if (!parseFrontmatter(filled)) {
    return { keep: false, reason: 'the template frontmatter could not be read back' };
  }

  return { keep: true, markdown: filled, suggestedName, stages: templateStages(filled) };
}

/**
 * Set the three frontmatter fields the caller owns: account, origin, capturedAt.
 *
 * The LLM cannot know any of them, so it writes placeholders — but what it
 * actually writes varies, and that used to decide whether they got filled at
 * all. The previous version matched `/^account: .+$/`, which needs at least one
 * character after the space, so a model that emitted a bare `account:` with an
 * empty value got no replacement: not the placeholder, not the real value,
 * silently. All three fields stayed blank, and a blank `capturedAt` was enough
 * to make the saved template unreadable (see `parseFrontmatter`).
 *
 * So this no longer pattern-matches what the model wrote. It rewrites the
 * frontmatter block, dropping any account/origin/capturedAt line the model
 * produced and appending our own. These three values are ours, not the model's;
 * whatever it put there carries no information worth preserving. "The model's
 * formatting decides whether provenance lands" is now unexpressible.
 */
function fillFrontmatter(
  markdown: string,
  account: string,
  origin: string,
  capabilitiesUsed: readonly string[],
): string {
  const now = new Date().toISOString();
  const capabilities = [...new Set(capabilitiesUsed.filter(Boolean))];
  const owned = [
    `account: ${account}`,
    `origin: ${origin}`,
    `capturedAt: ${now}`,
    ...(capabilities.length > 0 ? ['capabilities:', ...capabilities.map((id) => `  - ${id}`)] : []),
  ];

  const match = /^---\n([\s\S]*?)\n---/.exec(markdown);
  if (!match) {
    // No frontmatter block. The caller rejects this case separately; leave the
    // document untouched rather than inventing a block around it.
    return markdown;
  }

  const kept = withoutOwnedFrontmatter(match[1].split('\n'));

  const block = ['---', ...kept, ...owned, '---'].join('\n');
  return block + markdown.slice(match[0].length);
}

function withoutOwnedFrontmatter(lines: readonly string[]): string[] {
  const kept: string[] = [];
  let skippingCapabilities = false;
  for (const line of lines) {
    if (/^\s*(account|origin|capturedAt)\s*:/.test(line)) continue;
    if (/^\s*capabilities\s*:/.test(line)) {
      skippingCapabilities = true;
      continue;
    }
    if (skippingCapabilities && /^\s*-\s+/.test(line)) continue;
    skippingCapabilities = false;
    kept.push(line);
  }
  return kept;
}
