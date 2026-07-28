import type { SensitivityVerdict } from './sensitivity.js';
import { describeSensitivity } from './sensitivity.js';
import { visibleWidth } from '../cli/style.js';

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

  const answer = (
    await ask(
      strength === 'strong'
        ? `  Type "${STRONG_CONFIRM_WORD}" to proceed: `
        : '  Approve? [y/N] ',
    )
  ).trim();

  const approved =
    strength === 'strong'
      ? answer.toLowerCase() === STRONG_CONFIRM_WORD
      : answer.toLowerCase() === 'y';

  if (approved) {
    process.stdout.write('  Approved.\n');
    return { decision: 'approved' };
  }

  process.stdout.write('  Not approved.\n');

  // A bare "n" is a refusal, not a correction. Anything longer is the user
  // telling the model what to do differently, and that belongs in the transcript.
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
 * Example:
 *   ┌─ Confirmation required ──────────────────────────────────┐
 *   │  Change the price of the iPhone 15 Pro to 5499           │
 *   │                                                          │
 *   │  Action   fill                                           │
 *   │  Target   Price                                          │
 *   │  Change   5999  →  5499                                  │
 *   └──────────────────────────────────────────────────────────┘
 */
function renderCard(intent: WriteIntent, strength: ConfirmStrength): string {
  const rows: [string, string][] = [['Action', intent.verb]];

  rows.push(['Target', intent.targetLabel ?? intent.args[1] ?? '(unspecified)']);

  // An empty string is a real observation — the field is blank — so it is shown
  // as "(empty)" rather than as a row with nothing after the label, which reads
  // like the card failed to fill it in.
  const hasBefore = intent.before !== undefined && intent.before !== null;
  const hasAfter = intent.after !== undefined && intent.after !== null;

  if (hasBefore && hasAfter) {
    // One row, because what the user judges is the transition, not two values.
    rows.push(['Change', `${display(intent.before)}  →  ${display(intent.after)}`]);
  } else if (hasAfter) {
    rows.push(['Sets', display(intent.after)]);
  } else if (hasBefore) {
    rows.push(['Currently', display(intent.before)]);
  }

  if (!hasAfter) {
    // No value to set: show any arguments beyond the target, which is already
    // on its own row. Repeating the target as "Args" told the user nothing.
    const extra = intent.args.slice(2).join(' ');
    if (extra) rows.push(['Args', extra]);
  }

  // Why this one is being asked harder than the others. Without it a strong
  // confirmation is just a card that suddenly wants more typing.
  if (intent.sensitivity?.level === 'sensitive' && intent.sensitivity.reason) {
    rows.push(['Why', describeSensitivity(intent.sensitivity.reason)]);
  }

  const title =
    strength === 'strong' ? 'Strong confirmation required' : 'Confirmation required';

  // Widths are measured in terminal columns, not characters. A CJK label or a
  // Chinese purpose line occupies two columns per character, and padding by
  // `.length` would leave the right border ragged on exactly the pages this
  // product is aimed at.
  const labelWidth = Math.max(...rows.map(([l]) => visibleWidth(l)));
  const cells = rows.map(
    ([label, value]) => label + ' '.repeat(labelWidth - visibleWidth(label)) + '   ' + value,
  );
  const purposeLines = intent.purpose ? wrap(intent.purpose.trim(), 64) : [];

  const contentWidth = Math.max(
    ...cells.map(visibleWidth),
    ...purposeLines.map(visibleWidth),
    visibleWidth(title) + 2,
  );

  const top = `┌─ ${title} ` + '─'.repeat(Math.max(1, contentWidth - visibleWidth(title))) + '┐';
  const bodyWidth = visibleWidth(top) - 4; // inside the border, minus the two-space pad
  const bot = '└' + '─'.repeat(visibleWidth(top) - 2) + '┘';

  const lines: string[] = [];
  for (const line of purposeLines) lines.push(pad(line, bodyWidth));
  if (purposeLines.length > 0) lines.push(pad('', bodyWidth));
  for (const cell of cells) lines.push(pad(cell, bodyWidth));

  return [top, ...lines, bot].join('\n');
}

function pad(cell: string, bodyWidth: number): string {
  return '│  ' + cell + ' '.repeat(Math.max(0, bodyWidth - visibleWidth(cell))) + '│';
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
