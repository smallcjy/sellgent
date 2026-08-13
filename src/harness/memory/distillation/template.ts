import type { LlmClient } from '../../../runtime/llm/client.js';
import { parseFrontmatter } from '../knowledge/templateStore.js';

/**
 * 将完整教学会话蒸馏为可复用任务模板，或拒绝生成。模板在 route 基础上补充字段映射、
 * 数据转换规则和已知坑点，并输出人机都可读写的 Markdown。
 *
 * 输入必须是压缩后的完整会话而非最后一轮，因为教学通常跨多轮发生；由蒸馏器从问候、
 * 权限调整和失败尝试中识别真正工作流，无需用户预先声明录制边界。
 */

export interface TemplateDistillInput {
  /**
   * 经 compressTranscript 压缩的完整会话：用户表达、尝试动作与返回结果。
   */
  transcript: string;
  /** 执行教学的账号与 origin。 */
  account: string;
  origin: string;
  /**
   * 会话中 Agent 实际读取的知识文档；模板只能引用这些已在成功过程中证明有用的文档。
   */
  knowledgeUsed?: readonly string[];
  /** Kernel 实际 dispatch 操作时记录的 Capability ID。 */
  capabilitiesUsed?: readonly string[];
}

export type TemplateDistillResult =
  | { keep: true; markdown: string; suggestedName: string; stages: string[] }
  | { keep: false; reason: string };

/**
 * 提取模板 route 的阶段标题，供用户命名前确认蒸馏器识别了完整教学而非最后一小段。
 * 单阶段模板返回空数组，属于合法结果。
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
 * 从教学会话生成可落盘 Markdown，或给出拒绝原因。account、origin、capturedAt 等来源字段
 * 由调用方填充；任何疑问都拒绝生成，因为具名但错误的模板比缺少模板更具误导性。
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
 * 解析 LLM JSON verdict、填充 frontmatter 并校验结构；不可解析或缺少必需章节时拒绝。
 */
function parseTemplateVerdict(
  raw: string,
  account: string,
  origin: string,
  capabilitiesUsed: readonly string[],
): TemplateDistillResult {
  // 允许模型在 JSON 外包裹代码块。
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

  // 模板必须包含 frontmatter 和三个必需章节。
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

  // selector 会在后续页面静默失效，出现时直接拒绝。
  if (/@e\d+|\bdiv\.|\bcss=|xpath=|#[a-z][\w-]*\s*>|\[data-/i.test(markdown)) {
    return { keep: false, reason: 'the template contained element references' };
  }

  // 使用运行时可信来源填充账号、origin 和时间。
  const filled = fillFrontmatter(markdown, account, origin, capabilitiesUsed);

  // 用 Store 的同一解析器回读最终文档，避免“保存成功但以后无法加载”的假成功。
  if (!parseFrontmatter(filled)) {
    return { keep: false, reason: 'the template frontmatter could not be read back' };
  }

  return { keep: true, markdown: filled, suggestedName, stages: templateStages(filled) };
}

/**
 * 重写由调用方拥有的 frontmatter 字段。不能依赖 LLM placeholder 的具体格式进行替换；
 * account、origin、capturedAt 和 capabilities 都来自运行时事实，模型输出的同名字段必须
 * 丢弃后由调用方统一追加。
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
    // 缺少 frontmatter 由上层拒绝；此处不凭空构造结构。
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
