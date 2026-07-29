import type { SensitivityVerdict } from './sensitivity.js';
import { describeSensitivity } from './sensitivity.js';
import { visibleWidth, bold, dim, yellow, gray, cyan, glyph } from '../cli/style.js';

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

  const rows: [string, string][] = [['Action', intent.verb]];
  rows.push(['Target', intent.targetLabel ?? intent.args[1] ?? '(unspecified)']);

  const hasBefore = intent.before !== undefined && intent.before !== null;
  const hasAfter = intent.after !== undefined && intent.after !== null;

  if (hasBefore && hasAfter) {
    // dim the current value, highlight the new one — the eye should land on the change.
    const changeRow = dim(display(intent.before)) + '  ' + glyph.arrow + '  ' + cyan(bold(display(intent.after)));
    rows.push(['Change', changeRow]);
  } else if (hasAfter) {
    rows.push(['Sets', cyan(bold(display(intent.after)))]);
  } else if (hasBefore) {
    rows.push(['Currently', dim(display(intent.before))]);
  }

  if (!hasAfter) {
    const extra = intent.args.slice(2).join(' ');
    if (extra) rows.push(['Args', extra]);
  }

  if (intent.sensitivity?.level === 'sensitive' && intent.sensitivity.reason) {
    rows.push([sensitive ? yellow('Why') : 'Why', describeSensitivity(intent.sensitivity.reason)]);
  }

  const title = sensitive ? yellow('Strong confirmation required') : 'Confirmation required';
  const titlePlain = sensitive ? 'Strong confirmation required' : 'Confirmation required';

  const labelWidth = Math.max(...rows.map(([l]) => visibleWidth(l)));
  // Labels are dim; values keep their own colouring (set above per row).
  const cells = rows.map(
    ([label, value]) =>
      dim(label + ' '.repeat(labelWidth - visibleWidth(label))) + '   ' + value,
  );

  // Purpose sentence: bold and above the table so it reads first.
  const purposeLines = intent.purpose
    ? wrap(intent.purpose.trim(), 64).map((l) => bold(l))
    : [];

  // Content width is computed from visible (uncoloured) strings to avoid
  // ANSI escape lengths inflating the measurement.
  const plainCells = rows.map(
    ([label, value]) => label + ' '.repeat(labelWidth - visibleWidth(label)) + '   ' + visibleWidth(value),
  );
  const contentWidth = Math.max(
    ...cells.map((c) => visibleWidth(c)),
    ...(intent.purpose ? wrap(intent.purpose.trim(), 64).map(visibleWidth) : [0]),
    visibleWidth(titlePlain) + 2,
  );

  const hRule = '─';
  const top =
    border('┌─ ') +
    title +
    border(' ' + hRule.repeat(Math.max(1, contentWidth - visibleWidth(titlePlain))) + '┐');
  const bodyWidth = visibleWidth('┌─ ' + titlePlain + ' ' + hRule.repeat(Math.max(1, contentWidth - visibleWidth(titlePlain))) + '┐') - 4;
  const bot = border('└' + hRule.repeat(visibleWidth('┌─ ' + titlePlain + ' ' + hRule.repeat(Math.max(1, contentWidth - visibleWidth(titlePlain))) + '┐') - 2) + '┘');

  const lines: string[] = [];
  for (const line of purposeLines) lines.push(padBorder(line, bodyWidth, border));
  if (purposeLines.length > 0) lines.push(padBorder('', bodyWidth, border));
  for (const cell of cells) lines.push(padBorder(cell, bodyWidth, border));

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
