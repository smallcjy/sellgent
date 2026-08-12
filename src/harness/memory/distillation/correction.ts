import type { LlmClient } from '../../../runtime/llm/client.js';
import type { MemoryKind, NewMemoryEntry } from '../storage/memoryStore.js';

/**
 * Turn one user correction into a memory worth keeping — or decide it is not.
 *
 * A correction typed on a confirmation card is the highest-signal event the
 * system sees: nobody corrects an agent for no reason. But not every correction
 * generalizes. "not that one, the other row" is about this page in this moment
 * and is worthless next week; "always save as draft first" is a standing rule.
 * Storing the first kind is worse than storing nothing, because it takes up the
 * recall budget that the second kind needs.
 *
 * So distillation answers two questions: is this durable, and if so is it about
 * the site or about how this user works this account.
 */

export interface DistillInput {
  /** What the user typed instead of approving. */
  correction: string;
  /** The card they were answering — what the agent proposed. */
  trigger: string;
  origin: string;
  /** Chrome profile standing in for the account. */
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
 * Distill one correction. Returns `keep: false` on any doubt, including model
 * failure or unparseable output: a memory that should not have been stored is
 * more expensive than one that was missed, because the stored one will be
 * injected into future decisions on a real account.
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
      // Site knowledge is shared across accounts, so it carries no account.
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
 * Read the model's JSON verdict, tolerating a fenced code block around it.
 * Anything unparseable is a decline, not a guess.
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

  // An unrecognised kind defaults to the narrow scope rather than the broad one.
  const kind: MemoryKind = obj.kind === 'site_knowledge' ? 'site_knowledge' : 'working_strategy';

  return { keep: true, kind, text };
}
