import type { LlmClient } from '../../../runtime/llm/client.js';
import type { MemoryKind, NewMemoryEntry } from '../storage/memoryStore.js';

/**
 * 将用户纠正蒸馏为值得跨会话保存的 Memory，或拒绝保存。一次性目标修正不能泛化，
 * 只有持久规则和偏好才进入 Memory；蒸馏还必须判定其属于站点事实还是账号工作策略。
 */

export interface DistillInput {
  /** 用户未批准时输入的纠正。 */
  correction: string;
  /** 用户所回应的确认卡内容，即 Agent 原提议。 */
  trigger: string;
  origin: string;
  /** 代表账号身份的 Chrome profile。 */
  account?: string;
}

export type DistillResult =
  | { keep: true; entry: NewMemoryEntry }
  | { keep: false; reason: string };

const SYSTEM = `You decide whether a user's correction to a browser agent is worth remembering across sessions.

The user was shown a card describing a change the agent was about to make, and instead of approving it they typed a correction. You judge whether that correction states something durable.

Answer with JSON only:
{"keep": true, "kind": "site_knowledge" | "working_strategy", "text": "<the lesson, one sentence, imperative>"}
or
{"keep": false, "reason": "<short reason>"}

Keep it when the correction states a standing preference, a rule, or a fact about how the site works that would apply again on a later visit.

Do NOT keep it when the correction only identifies a different target on this specific page ("no, the other one", "the second row", "not that product"), fixes a one-off value, or is a question. These do not generalize, and storing them crowds out the ones that do.

kind:
- "site_knowledge" — how this site's pages behave. True for anyone with an account on it. Example: "the price field only appears after expanding the Variants section".
- "working_strategy" — how THIS user wants THEIR account worked. Another user, or the same user's other account, could reasonably want the opposite. Example: "never publish immediately; save as draft first".

When it could be either, choose "working_strategy". Filing a preference as site knowledge applies it to the user's other accounts, where it may be exactly wrong.

Write "text" as an instruction to the agent, not as a report of what happened. "Use the full legal name, not just the first name" — not "the user said to use the full name".

**Keep the specifics.** A rule without the value it refers to cannot be acted on later: "use the full legal name" leaves the agent still having to ask what the name is, which defeats the point of remembering. If the correction names a value, a spelling, a threshold, or a place, put it in the text — "Use the full legal name 'Ryan Cai', not just the first name".

One exception, and it is absolute: never store a password, verification code, payment detail, or anything else that would be a credential. If the durable part of a correction cannot be written down without one, answer {"keep": false}.`;

/**
 * 蒸馏一条纠正。模型失败、输出不可解析或存在疑问时返回 keep:false；漏存只损失一次复用，
 * 错存则会污染以后真实账号上的决策。
 */
export async function distillCorrection(
  input: DistillInput,
  llm: LlmClient,
  signal?: AbortSignal,
): Promise<DistillResult> {
  if (!input.correction.trim()) {
    return { keep: false, reason: 'empty correction' };
  }

  let text: string;
  try {
    const response = await llm.chat(
      [
        { role: 'system', content: SYSTEM },
        {
          role: 'user',
          content: `The agent proposed: ${input.trigger}\nThe user typed instead: ${input.correction}`,
        },
      ],
      [],
      { ...(signal ? { signal } : {}) },
    );
    text = response.text?.trim() ?? '';
  } catch {
    return { keep: false, reason: 'the distiller could not be reached' };
  }

  const parsed = parseVerdict(text);
  if (!parsed.keep) return parsed;

  return {
    keep: true,
    entry: {
      kind: parsed.kind,
      origin: input.origin,
      // site knowledge 跨账号共享，因此不携带 account。
      ...(parsed.kind === 'working_strategy' && input.account
        ? { account: input.account }
        : {}),
      text: parsed.text,
      trigger: input.trigger,
    },
  };
}

type Verdict =
  | { keep: true; kind: MemoryKind; text: string }
  | { keep: false; reason: string };

/**
 * 解析模型 JSON verdict，允许外层代码块；不可解析时拒绝而不猜测。
 */
function parseVerdict(raw: string): Verdict {
  const json = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const start = json.indexOf('{');
  const end = json.lastIndexOf('}');
  if (start === -1 || end <= start) {
    return { keep: false, reason: 'the distiller did not answer in JSON' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(json.slice(start, end + 1));
  } catch {
    return { keep: false, reason: 'the distiller did not answer in JSON' };
  }

  const obj = parsed as { keep?: unknown; kind?: unknown; text?: unknown; reason?: unknown };
  if (obj.keep !== true) {
    return {
      keep: false,
      reason: typeof obj.reason === 'string' && obj.reason.trim() ? obj.reason.trim() : 'not durable',
    };
  }

  const text = typeof obj.text === 'string' ? obj.text.trim() : '';
  if (!text) return { keep: false, reason: 'the distiller returned no lesson' };

  // 无法识别的 kind 默认落入较窄账号作用域，避免意外跨账号共享。
  const kind: MemoryKind = obj.kind === 'site_knowledge' ? 'site_knowledge' : 'working_strategy';

  return { keep: true, kind, text };
}
