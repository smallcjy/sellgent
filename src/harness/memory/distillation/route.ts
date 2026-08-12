import type { LlmClient } from '../../../runtime/llm/client.js';

/**
 * Turn one successful run into a reusable route — or decide it is not one.
 *
 * The user cannot write this themselves. They asked for an outcome; they do not
 * know which path the agent actually took, which tab the field turned out to be
 * on, or which of the two save buttons was the right one. So the route is
 * induced from the trajectory, which is also what AWM (2409.07429) found works:
 * workflows induced from traces, in text, lifted Mind2Web by 51.1% relative.
 *
 * Text, not code, and no selectors. A stored selector is a stored assumption
 * that the page has not changed, and it fails silently. The path is prose the
 * model reads before looking at the live page — it shortens the search, it does
 * not replace it.
 */

export interface RouteDistillInput {
  /** What the user asked for, verbatim. Becomes the retrieval key. */
  instruction: string;
  /** The agent's own summary of what it did, from `finish`. */
  summary: string;
  /** Purposes of the browser commands that ran, in order. */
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
 * Induce a route. Declines on any doubt, including model failure or
 * unparseable output.
 *
 * The asymmetry is the same one that governs the correction distiller, and
 * sharper here: a bad correction wastes recall budget, a bad route sends the
 * model somewhere wrong with confidence.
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

/** Read the JSON verdict, tolerating a fenced block. Unparseable is a decline. */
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

  // A selector that slipped through is not repaired, it is declined. The
  // instruction against them is explicit, so one appearing means the output is
  // not trustworthy — and a stored selector fails silently later.
  if (/@e\d+|\bdiv\.|\bcss=|xpath=|#[a-z][\w-]*\s*>|\[data-/i.test(path)) {
    return { keep: false, reason: 'the route contained element references' };
  }

  return { keep: true, goal, path };
}
