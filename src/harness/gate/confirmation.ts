import type { SensitivityVerdict } from './sensitivity.js';
import { describeSensitivity } from './sensitivity.js';
import { visibleWidth, bold, dim, yellow, gray, cyan, glyph } from '../../cli/style.js';

/**
 * What the gate knows about the pending write before asking the user.
 */
export interface WriteIntent {
  /** The agent-browser subcommand, e.g. "fill" or "click". */
  verb: string;
  /** All arguments to the subcommand. */
  args: readonly string[];
  /** Human-readable description of the target element, if available. */
  targetLabel?: string;
  /** Repeated table values can be collapsed under this visible field name. */
  groupLabel?: string;
  /** Value observed on the page before this write. */
  before: unknown;
  /** Value the write would set. Undefined for non-value writes like click. */
  after?: unknown;
  /**
   * The model's one-line statement of what it is doing and why.
   *
   * This card is now the only place the user is asked, so the sentence that used
   * to arrive as prose ("change the price of the iPhone 15 Pro from 5999 to
   * 5499") has to arrive here instead. Without it the card reads as
   * `fill / @e2 / 5999 → 5499`, which asks a non-programmer to judge something
   * they were never shown.
   */
  purpose?: string;
  /** Ordinary or sensitive, and why. Decides which strength of ask is used. */
  sensitivity?: SensitivityVerdict;
}

/** How hard the user has to work to approve. */
export type ConfirmStrength = 'confirm' | 'strong';

/**
 * The word a strong confirmation requires, typed in full.
 *
 * A single keystroke is muscle memory after the tenth card. Something that has
 * to be spelled out cannot be answered without reading the question, which is
 * the entire point of the tier PRODUCT.md reserves for payments, deletions, and
 * credentials.
 */
export const STRONG_CONFIRM_WORD = 'confirm';

export type ConfirmationResult =
  | { decision: 'approved' }
  /**
   * `correction` is whatever the user typed instead of approving.
   *
   * It is carried rather than dropped because the card replaced a prose
   * exchange, and in that exchange "not the Pro, the standard one" was a usable
   * answer. Discarding it would make the user say it twice — one ask on paper,
   * two in practice.
   */
  | { decision: 'rejected'; correction?: string };

/**
 * Reads one inline answer from the user.
 *
 * Injected by the runtime rather than built here. The CLI already owns stdin in
 * raw mode; a second reader on the same stream is what made typed characters
 * vanish and left the terminal unusable after the first write. There is one
 * reader, and it belongs to the CLI.
 *
 * An empty string means "no answer" — Ctrl+C, EOF, or a bare Enter. All three
 * are not-approval.
 */
export type AskFn = (prompt: string) => Promise<string>;

/**
 * Show the confirmation card and wait for the user's answer.
 *
 * Fail-closed at both strengths: an ordinary write needs "y", a sensitive one
 * needs the whole word, and anything else is a rejection. There is no timeout —
 * the user is being asked a question about their own account, and a clock that
 * answers on their behalf would answer wrong. Ctrl+C cancels.
 */
export async function askConfirmation(
  intent: WriteIntent,
  ask: AskFn,
  strength: ConfirmStrength = 'confirm',
): Promise<ConfirmationResult> {
  process.stdout.write('\n' + renderCard(intent, strength) + '\n');

  const sensitive = strength === 'strong';
  const promptIcon = sensitive ? yellow(glyph.warn + ' ') : dim(glyph.prompt + ' ');

  const answer = (
    await ask(
      sensitive
        ? `  ${promptIcon}Type "${STRONG_CONFIRM_WORD}" to proceed: `
        : `  ${promptIcon}Approve? [y/N] `,
    )
  ).trim();

  const approved =
    strength === 'strong'
      ? answer.toLowerCase() === STRONG_CONFIRM_WORD
      : answer.toLowerCase() === 'y';

  if (approved) {
    process.stdout.write(dim('  Approved.\n'));
    return { decision: 'approved' };
  }

  process.stdout.write(dim('  Not approved.\n'));

  const correction = isCorrection(answer, strength) ? answer : undefined;
  return { decision: 'rejected', ...(correction ? { correction } : {}) };
}

/**
 * Show one card for N writes and wait for a single answer.
 *
 * "Batch the ask, not the bind": one human decision covers every item, but each
 * item still gets its own credential, its own before/after, its own readback —
 * nothing here changes what a single write is checked against, only how many of
 * them one approval releases.
 *
 * Same fail-closed rule as `askConfirmation`, at whichever strength the gate
 * decided for the batch as a whole (see `Gate.requestBatchWrite`: any sensitive
 * item raises every item to strong).
 */
export async function askBatchConfirmation(
  intents: readonly WriteIntent[],
  purpose: string | undefined,
  ask: AskFn,
  strength: ConfirmStrength,
): Promise<ConfirmationResult> {
  process.stdout.write('\n' + renderBatchCard(intents, purpose, strength) + '\n');

  const sensitive = strength === 'strong';
  const promptIcon = sensitive ? yellow(glyph.warn + ' ') : dim(glyph.prompt + ' ');

  const answer = (
    await ask(
      sensitive
        ? `  ${promptIcon}Type "${STRONG_CONFIRM_WORD}" to proceed with all ${intents.length}: `
        : `  ${promptIcon}Approve all ${intents.length}? [y/N] `,
    )
  ).trim();

  const approved =
    strength === 'strong'
      ? answer.toLowerCase() === STRONG_CONFIRM_WORD
      : answer.toLowerCase() === 'y';

  if (approved) {
    process.stdout.write(dim('  Approved.\n'));
    return { decision: 'approved' };
  }

  process.stdout.write(dim('  Not approved.\n'));

  const correction = isCorrection(answer, strength) ? answer : undefined;
  return { decision: 'rejected', ...(correction ? { correction } : {}) };
}

/** Short negatives are refusals; real sentences are instructions. */
function isCorrection(answer: string, strength: ConfirmStrength): boolean {
  if (answer === '') return false;
  const lower = answer.toLowerCase();
  if (['n', 'no', 'y', 'nope', 'cancel', 'stop'].includes(lower)) return false;
  // At strong strength a near-miss on the word is a failed approval attempt,
  // not a new instruction — passing "Confirm!" to the model as a correction
  // would have it guess at an instruction the user never gave.
  if (strength === 'strong' && lower.startsWith(STRONG_CONFIRM_WORD)) return false;
  return true;
}

/**
 * Render the confirmation card as a terminal string.
 *
 * Visual language:
 * - ordinary write  → gray border, dim label text, cyan "after" value
 * - sensitive/strong → yellow border throughout, bolded purpose line
 * - before → after  → dim(before)  →  bold(after)  so the eye goes to what changes
 * - purpose sentence → bold, above the table, separated by a blank row
 */
function renderCard(intent: WriteIntent, strength: ConfirmStrength): string {
  const sensitive = strength === 'strong';
  // Border colorizer: yellow for sensitive ops so the card is unmissable,
  // gray for ordinary ops so it reads as "routine but requires attention".
  const border = sensitive ? yellow : gray;

  const fields: [string, string][] = [['Action', intent.verb]];
  fields.push(['Target', intent.targetLabel ?? intent.args[1] ?? '(unspecified)']);

  const hasBefore = intent.before !== undefined && intent.before !== null;
  const hasAfter = intent.after !== undefined && intent.after !== null;

  if (hasBefore && hasAfter) {
    // dim the current value, highlight the new one — the eye should land on the change.
    const changeRow = dim(display(intent.before)) + '  ' + glyph.arrow + '  ' + cyan(bold(display(intent.after)));
    fields.push(['Change', changeRow]);
  } else if (hasAfter) {
    fields.push(['Sets', cyan(bold(display(intent.after)))]);
  } else if (hasBefore) {
    fields.push(['Currently', dim(display(intent.before))]);
  }

  if (!hasAfter) {
    const extra = intent.args.slice(2).join(' ');
    if (extra) fields.push(['Args', extra]);
  }

  if (intent.sensitivity?.level === 'sensitive' && intent.sensitivity.reason) {
    fields.push([sensitive ? yellow('Why') : 'Why', describeSensitivity(intent.sensitivity.reason)]);
  }

  const labelWidth = Math.max(...fields.map(([l]) => visibleWidth(l)));
  // Labels are dim; values keep their own colouring (set above per row).
  const rows = fields.map(
    ([label, value]) =>
      dim(label + ' '.repeat(labelWidth - visibleWidth(label))) + '   ' + value,
  );

  const title = sensitive ? yellow('Strong confirmation required') : 'Confirmation required';
  const titlePlain = sensitive ? 'Strong confirmation required' : 'Confirmation required';

  return drawCard(title, titlePlain, intent.purpose, rows, border);
}

/**
 * Render one card for a batch of writes.
 *
 * The plan hiding in a batch is the write that does not match the others, and
 * enumerating forty near-identical rows is how a human stops reading before
 * reaching it. So: when one value dominates, the card collapses to "N of M →
 * value (pattern)" plus an explicit, un-collapsed list of whatever deviates.
 * Only when there is no dominant value does it fall back to listing everything
 * — a small batch reads fine either way, and this never silently drops a row.
 */
function renderBatchCard(
  intents: readonly WriteIntent[],
  purpose: string | undefined,
  strength: ConfirmStrength,
): string {
  const sensitive = strength === 'strong';
  const border = sensitive ? yellow : gray;

  const groups = new Map<string, WriteIntent[]>();
  for (const intent of intents) {
    const key = `${intent.groupLabel ?? ''}\u0000${display(intent.after)}`;
    const arr = groups.get(key);
    if (arr) arr.push(intent);
    else groups.set(key, [intent]);
  }
  const [dominantKey, dominantItems] = [...groups.entries()].sort(
    (a, b) => b[1].length - a[1].length,
  )[0] ?? ['', []];
  const isDominant = intents.length >= 3 && dominantItems.length / intents.length >= 0.6;

  const rows: string[] = [];
  if (isDominant) {
    rows.push(`${dominantItems.length} of ${intents.length} writes → ${cyan(bold(display(dominantItems[0]?.after)))} (pattern)`);
    const exceptions = intents.filter((i) => `${i.groupLabel ?? ''}\u0000${display(i.after)}` !== dominantKey);
    if (exceptions.length > 0) {
      rows.push('');
      rows.push(yellow(`${glyph.warn} ${exceptions.length} deviate from the pattern:`));
      for (const ex of exceptions) {
        const target = ex.targetLabel ?? ex.args[1] ?? '?';
        rows.push(`  ${target} → ${cyan(bold(display(ex.after)))}`);
      }
    }
  } else {
    // Table plans often contain several equally-sized field patterns (for
    // example 30 prices, 30 stocks, and 90 dimensions). Showing all 210 rows
    // makes the confirmation less readable, not more. Collapse only groups the
    // caller explicitly named; ordinary batches retain their item-by-item card.
    const grouped = [...groups.values()].filter((items) => items[0]?.groupLabel && items.length >= 3);
    const groupedItems = new Set(grouped.flat());
    for (const items of grouped) {
      rows.push(`${items.length} × ${items[0]!.groupLabel} → ${cyan(bold(display(items[0]!.after)))} (pattern)`);
    }
    for (const intent of intents) {
      if (groupedItems.has(intent)) continue;
      const target = intent.targetLabel ?? intent.args[1] ?? '?';
      const hasBefore = intent.before !== undefined && intent.before !== null;
      const change = hasBefore
        ? `${dim(display(intent.before))}  ${glyph.arrow}  ${cyan(bold(display(intent.after)))}`
        : cyan(bold(display(intent.after)));
      rows.push(`${target}   ${change}`);
    }
  }

  const sensitiveReasons = new Set(
    intents
      .filter((i): i is WriteIntent & { sensitivity: SensitivityVerdict } =>
        i.sensitivity?.level === 'sensitive' && i.sensitivity.reason !== undefined,
      )
      .map((i) => describeSensitivity(i.sensitivity.reason!)),
  );
  if (sensitiveReasons.size > 0) {
    rows.push('', yellow(`Why: ${[...sensitiveReasons].join('; ')}`));
  }

  const title = sensitive
    ? yellow(`Strong confirmation required (${intents.length} writes)`)
    : `Confirmation required (${intents.length} writes)`;
  const titlePlain = `${sensitive ? 'Strong confirmation required' : 'Confirmation required'} (${intents.length} writes)`;

  return drawCard(title, titlePlain, purpose, rows, border);
}

/**
 * Draw the card frame — border, title, wrapped purpose, body rows — shared by
 * the single-write and batch cards. Same box math either way; only the rows
 * (and whether they are field pairs or free text) differ between callers.
 */
function drawCard(
  title: string,
  titlePlain: string,
  purpose: string | undefined,
  rows: string[],
  border: (s: string) => string,
): string {
  // Purpose sentence: bold and above the rows so it reads first.
  const purposeLines = purpose?.trim() ? wrap(purpose.trim(), 64).map((l) => bold(l)) : [];

  const contentWidth = Math.max(
    ...rows.map(visibleWidth),
    ...purposeLines.map(visibleWidth),
    visibleWidth(titlePlain) + 2,
  );

  const hRule = '─';
  const headerPlain =
    '┌─ ' + titlePlain + ' ' + hRule.repeat(Math.max(1, contentWidth - visibleWidth(titlePlain))) + '┐';
  const top =
    border('┌─ ') +
    title +
    border(' ' + hRule.repeat(Math.max(1, contentWidth - visibleWidth(titlePlain))) + '┐');
  const bodyWidth = visibleWidth(headerPlain) - 4;
  const bot = border('└' + hRule.repeat(visibleWidth(headerPlain) - 2) + '┘');

  const lines: string[] = [];
  for (const line of purposeLines) lines.push(padBorder(line, bodyWidth, border));
  if (purposeLines.length > 0) lines.push(padBorder('', bodyWidth, border));
  for (const row of rows) lines.push(padBorder(row, bodyWidth, border));

  return [top, ...lines, bot].join('\n');
}

function padBorder(cell: string, bodyWidth: number, border: (s: string) => string): string {
  return border('│') + '  ' + cell + ' '.repeat(Math.max(0, bodyWidth - visibleWidth(cell))) + border('│');
}

/** A blank value is a fact about the field, not a missing row. */
function display(value: unknown): string {
  const text = String(value);
  return text.trim() === '' ? '(empty)' : text;
}

/**
 * Wrap on word boundaries; the purpose is a sentence, not a column.
 *
 * `width` is in terminal columns. Chinese has no spaces, so a long Chinese
 * sentence arrives as one "word" — it is broken by column instead, which is the
 * right break for a script that has no word boundaries to respect.
 */
function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';

  const flush = (): void => {
    if (line) lines.push(line);
    line = '';
  };

  for (const word of text.split(/\s+/).filter(Boolean)) {
    const sep = line === '' ? '' : ' ';
    if (visibleWidth(line) + visibleWidth(sep) + visibleWidth(word) <= width) {
      line += sep + word;
      continue;
    }
    flush();
    // A single word wider than the box: break it by column.
    if (visibleWidth(word) <= width) {
      line = word;
      continue;
    }
    for (const ch of word) {
      if (visibleWidth(line) + visibleWidth(ch) > width) flush();
      line += ch;
    }
  }
  flush();
  return lines;
}
