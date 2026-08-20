import type { LlmClient } from '../../../runtime/llm/client.js';

/**
 * 将一次成功轨迹蒸馏为可复用 route，或拒绝保存。route 只包含自然语言导航提示，不包含
 * selector 或可执行代码；它只缩短实时页面上的搜索，不能替代重新感知页面。
 */

export interface RouteDistillInput {
  /** 用户原始请求，作为检索键。 */
  instruction: string;
  /** Agent 通过 Completion Gate 后给出的执行总结。 */
  summary: string;
  /** 已执行浏览器命令的语义目的，按顺序记录。 */
  steps: readonly string[];
}

export type RouteDistillResult =
  | { keep: true; goal: string; path: string }
  | { keep: false; reason: string };

const SYSTEM = `You turn one successful browser-agent run into a reusable route, so the same kind of task takes fewer steps next time.

Answer with JSON only:
{"keep": true, "goal": "<what the user wanted, short and general>", "path": "<how to get there, 1-4 sentences>"}
or
{"keep": false, "reason": "<short reason>"}

"goal" is a retrieval key. It has to match how someone would phrase the same request later, so keep it general and drop this run's specific values: "list a new product", not "list the X200 wireless mouse for 89 yuan".

"path" is navigation guidance, in prose. Name the pages, tabs, sections and buttons that had to be found. Include anything that was not obvious — a control in an unexpected place, a step that had to happen before another one worked, a section that had to be expanded first. Write it as directions to someone who has never done it.

Never write CSS selectors, XPath, or element references like @e5. They are meaningless in a later session. Use the words shown on the page instead: the "Save draft" button, the "Pricing" tab.

Never write the data from this run — no prices, no titles, no quantities. Those are inputs to the task, not the route to it. A route that carries last time's values would apply them again.

Do NOT keep it when:
- the task was a single obvious step, or was pure browsing with nothing found
- the path is just "open the URL" with no navigation worth remembering
- what happened was so specific to this one record that no later task would follow the same path`;

/**
 * 蒸馏 route；模型失败、输出不可解析或存在疑问时一律拒绝。漏存只会导致下次重新探索，
 * 错存却会让模型带着错误路径行动，因此采取保守方向。
 */
export async function distillRoute(
  input: RouteDistillInput,
  llm: LlmClient,
  signal?: AbortSignal,
): Promise<RouteDistillResult> {
  if (input.steps.length === 0) {
    return { keep: false, reason: 'nothing was done' };
  }

  let text: string;
  try {
    const response = await llm.chat(
      [
        { role: 'system', content: SYSTEM },
        {
          role: 'user',
          content: [
            `The user asked: ${input.instruction}`,
            '',
            'The agent took these steps, in order:',
            ...input.steps.map((s, i) => `${i + 1}. ${s}`),
            '',
            `The agent reported: ${input.summary}`,
          ].join('\n'),
        },
      ],
      [],
      { ...(signal ? { signal } : {}) },
    );
    text = response.text?.trim() ?? '';
  } catch {
    return { keep: false, reason: 'the route distiller could not be reached' };
  }

  return parseRouteVerdict(text);
}

/** 解析 JSON verdict，允许外层代码块；不可解析时拒绝保存。 */
function parseRouteVerdict(raw: string): RouteDistillResult {
  const json = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const start = json.indexOf('{');
  const end = json.lastIndexOf('}');
  if (start === -1 || end <= start) {
    return { keep: false, reason: 'the route distiller did not answer in JSON' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(json.slice(start, end + 1));
  } catch {
    return { keep: false, reason: 'the route distiller did not answer in JSON' };
  }

  const obj = parsed as { keep?: unknown; goal?: unknown; path?: unknown; reason?: unknown };
  if (obj.keep !== true) {
    return {
      keep: false,
      reason:
        typeof obj.reason === 'string' && obj.reason.trim() ? obj.reason.trim() : 'not reusable',
    };
  }

  const goal = typeof obj.goal === 'string' ? obj.goal.trim() : '';
  const path = typeof obj.path === 'string' ? obj.path.trim() : '';
  if (!goal || !path) {
    return { keep: false, reason: 'the route distiller returned no route' };
  }

  // selector 出现说明输出违背明确约束，直接拒绝而非尝试修补，避免保存后静默失效。
  if (/@e\d+|\bdiv\.|\bcss=|xpath=|#[a-z][\w-]*\s*>|\[data-/i.test(path)) {
    return { keep: false, reason: 'the route contained element references' };
  }

  return { keep: true, goal, path };
}
