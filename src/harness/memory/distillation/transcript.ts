import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { splitTurns, estimateTokens } from '../../session/tokenEstimate.js';
import { BROWSER_TOOL_NAME, KNOWLEDGE_TOOL_NAME } from '../../kernel/tools.js';
import { originOf } from '../retrieval/controller.js';

/**
 * Compress a whole session into the material a template is distilled from.
 *
 * Why the whole session, and not the last run
 * -------------------------------------------
 * Teaching is multi-turn. A user teaching SKU registration says "first pick the
 * colour", then "now the retail price", then "no, clear that row and do it
 * again" — twenty turns of it. The trajectory the kernel keeps is per-turn and
 * single-slot, so by the time they ask to save a template, nineteen of those
 * turns have been overwritten by the twentieth. Measured on a real teaching
 * session: 10 steps captured out of 124, and the 10 were the last thing typed
 * rather than the point of the lesson.
 *
 * The session transcript has all of it, and it is already on disk. So the
 * material comes from here instead, and the distiller is the one that decides
 * which stretch of it is the workflow.
 *
 * What survives compression, and why
 * ----------------------------------
 * A raw transcript is ~566k characters, almost all of it page snapshots. What
 * is worth keeping is the part a page snapshot cannot reconstruct:
 *
 * - **User messages, verbatim.** The teaching itself. On the session this was
 *   built against, every word the user typed came to 939 characters — the
 *   cheapest and densest thing in the file, so it is never truncated.
 * - **Command purposes.** Already one line of prose about intent, written for
 *   the progress display. `fill @e3 5499` says nothing a later session can use;
 *   "填写1602A的零售价" does.
 * - **The first line of each tool result**, capped. Enough to tell a success
 *   from a failure, not enough to drag a snapshot in.
 *
 * Errors are kept deliberately. "@e183 is no longer the element you selected"
 * and a command repeated three times are where the pitfalls section comes from
 * — they exist only in the turns that went wrong, which is exactly the material
 * the old writes-only filter threw away.
 *
 * Assistant prose is dropped. The model narrating its own reasoning is not
 * something the user taught, and it is the bulkiest text left after snapshots.
 */

/** The compressed session, ready to hand to the distiller. */
export interface CompressedTranscript {
  /** The transcript as prose, one line per event. */
  text: string;
  /** The origin most of the work happened on, or '' when undecidable. */
  origin: string;
  /** Knowledge documents read during the session, in first-use order. */
  knowledgeUsed: string[];
  /** Capability ids whose operations were actually dispatched in the session. */
  capabilitiesUsed: string[];
  /** Turns dropped from the front to fit the budget. Zero when nothing was. */
  droppedTurns: number;
  /** Turns represented in `text`. */
  turnCount: number;
}

export interface CompressOptions {
  /**
   * Token ceiling for the transcript. Omitted or zero means no ceiling.
   *
   * Half the context budget is the intended value: the distiller call carries
   * the system prompt as well, and a transcript that filled the window would
   * leave nothing to answer with.
   */
  budget?: number;
  charsPerToken?: number;
}

/** Tool-result lines that carry no information worth a line of transcript. */
const NOISE = /^(✓\s*Done|acknowledged)\.?$/i;

/** How much of a tool result's first line is kept. */
const RESULT_CHARS = 70;

/**
 * Compress a session transcript into distillation material.
 *
 * Pure: no IO, no clock, no LLM. The whole thing is decidable from the messages,
 * which is what lets an old session be templated long after its browser is gone
 * — there is nothing live to ask.
 */
export function compressTranscript(
  messages: readonly ChatCompletionMessageParam[],
  opts: CompressOptions = {},
): CompressedTranscript {
  const turns = splitTurns([...messages]);
  const charsPerToken = opts.charsPerToken ?? 4;
  const budget = opts.budget ?? 0;

  // Drop from the front, one turn at a time, until it fits. The front is where
  // the throwaway goes — greetings, opening the site, getting the permission
  // level right — and the back is where teaching gets specific, so losing the
  // oldest turn costs the least. Never drops the last one: a transcript of
  // nothing is worse than a transcript over budget.
  let start = 0;
  if (budget > 0) {
    while (start < turns.length - 1) {
      const text = render(turns.slice(start));
      const cost = estimateTokens([{ role: 'system', content: text }], { charsPerToken });
      if (cost <= budget) break;
      start++;
    }
  }

  const kept = turns.slice(start);

  return {
    text: render(kept),
    origin: dominantOrigin(kept),
    knowledgeUsed: knowledgeRead(kept),
    capabilitiesUsed: capabilityUse(kept),
    droppedTurns: start,
    turnCount: kept.length,
  };
}

/** One line per event: the user's words, what was attempted, what came back. */
function render(turns: readonly ChatCompletionMessageParam[][]): string {
  const lines: string[] = [];

  for (const turn of turns) {
    for (const m of turn) {
      if (m.role === 'user') {
        const content = typeof m.content === 'string' ? m.content : '';
        // Newlines become separators rather than line breaks so one user
        // message stays one visually distinct block in the rendered transcript.
        lines.push('', `[USER] ${content.trim().replace(/\n+/g, ' / ')}`);
        continue;
      }

      if (m.role === 'assistant' && 'tool_calls' in m && m.tool_calls) {
        for (const call of m.tool_calls) {
          if (!('function' in call)) continue;
          const { name, arguments: args } = call.function;

          if (name === BROWSER_TOOL_NAME) {
            const parsed = safeParse(args);
            const purpose = typeof parsed?.purpose === 'string' ? parsed.purpose : '';
            const command = Array.isArray(parsed?.command) ? parsed.command : [];
            const verb = typeof command[0] === 'string' ? command[0] : '?';
            // A malformed call still gets a line: the model asking for
            // something unparseable, then retrying, is itself a pitfall.
            lines.push(`  · ${purpose || '(no purpose given)'}   [${verb}]`);
          } else if (name === KNOWLEDGE_TOOL_NAME) {
            const parsed = safeParse(args);
            const doc = typeof parsed?.name === 'string' ? parsed.name : '';
            lines.push(`  · [read knowledge document] ${doc}`);
          }
        }
        continue;
      }

      if (m.role === 'tool') {
        const line = firstLine(m.content);
        if (line) lines.push(`      → ${line}`);
      }
    }
  }

  return lines.join('\n').trim();
}

/**
 * The informative first line of a tool result, or '' when there is none.
 *
 * Page snapshots are the reason this exists: they are the bulk of a transcript
 * and none of its meaning. They are recognised by the delimiter the browser
 * wraps them in rather than by size, so a short snapshot is dropped too.
 */
function firstLine(content: unknown): string {
  if (typeof content !== 'string') return '';
  const trimmed = content.replace(/^\[sellgent-capability:\s*[^\]\s]+\]\s*\n?/, '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('--- AGENT_BROWSER_PAGE_CONTENT')) return '';

  const first = trimmed.split('\n')[0]!.trim();
  if (!first || NOISE.test(first)) return '';

  return first.length > RESULT_CHARS ? `${first.slice(0, RESULT_CHARS)}…` : first;
}

/** Capability provenance is written by the kernel at dispatch, not inferred from model text. */
function capabilityUse(turns: readonly ChatCompletionMessageParam[][]): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const turn of turns) {
    for (const message of turn) {
      if (message.role !== 'tool' || typeof message.content !== 'string') continue;
      const match = /^\[sellgent-capability:\s*([^\]\s]+)\]/.exec(message.content);
      const id = match?.[1];
      if (!id || seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

/**
 * The origin the session actually worked on.
 *
 * By frequency rather than by last-seen: a teaching session opens a login page,
 * bounces through a redirect, and then spends thirty turns on one product form.
 * The form is the origin a template belongs to, and it is the one that appears
 * most. Last-seen would pick whatever the final stray read touched.
 *
 * Two sources, because both appear in real transcripts: the `origin=` marker on
 * page-content headers, and a bare URL returned by `get url`.
 */
function dominantOrigin(turns: readonly ChatCompletionMessageParam[][]): string {
  const counts = new Map<string, number>();

  const bump = (raw: string): void => {
    const origin = originOf(raw);
    if (!origin) return;
    counts.set(origin, (counts.get(origin) ?? 0) + 1);
  };

  for (const turn of turns) {
    for (const m of turn) {
      if (m.role !== 'tool' || typeof m.content !== 'string') continue;
      const marker = /origin=(\S+)/.exec(m.content);
      if (marker) {
        bump(marker[1]!);
        continue;
      }
      const url = /^https?:\/\/\S+/.exec(m.content.trim());
      if (url) bump(url[0]);
    }
  }

  let best = '';
  let most = 0;
  for (const [origin, count] of counts) {
    if (count > most) {
      best = origin;
      most = count;
    }
  }
  return best;
}

/**
 * Knowledge documents read during the session, in first-use order.
 *
 * Taken from the calls that were made, not from what exists on disk — same rule
 * the trajectory used. A document earns its place in the template by having
 * been useful on the run being templated.
 */
function knowledgeRead(turns: readonly ChatCompletionMessageParam[][]): string[] {
  const seen = new Set<string>();
  const names: string[] = [];

  for (const turn of turns) {
    for (const m of turn) {
      if (m.role !== 'assistant' || !('tool_calls' in m) || !m.tool_calls) continue;
      for (const call of m.tool_calls) {
        if (!('function' in call) || call.function.name !== KNOWLEDGE_TOOL_NAME) continue;
        const parsed = safeParse(call.function.arguments);
        const name = typeof parsed?.name === 'string' ? parsed.name.trim() : '';
        if (!name || seen.has(name)) continue;
        seen.add(name);
        names.push(name);
      }
    }
  }

  return names;
}

/** Tool arguments as an object, or undefined. Malformed calls are real. */
function safeParse(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}
