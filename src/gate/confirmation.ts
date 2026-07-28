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
}

export type ConfirmationResult = 'approved' | 'rejected';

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
 * Fail-closed: anything other than an explicit "y" is a rejection. There is no
 * timeout — the user is being asked a question about their own account, and a
 * clock that answers on their behalf would answer wrong. Ctrl+C cancels.
 */
export async function askConfirmation(
  intent: WriteIntent,
  ask: AskFn,
): Promise<ConfirmationResult> {
  process.stdout.write('\n' + renderCard(intent) + '\n');
  const answer = await ask('  Approve? [y/N] ');
  const approved = answer.trim().toLowerCase() === 'y';
  process.stdout.write(approved ? '  Approved.\n' : '  Not approved.\n');
  return approved ? 'approved' : 'rejected';
}

/**
 * Render the confirmation card as a terminal string.
 *
 * Example:
 *   ┌─ Confirmation required ─────────────────────────────────┐
 *   │  Action:   fill                                          │
 *   │  Target:   Price field (#price-input)                    │
 *   │  Before:   5999                                          │
 *   │  After:    5499                                          │
 *   └──────────────────────────────────────────────────────────┘
 */
function renderCard(intent: WriteIntent): string {
  const rows: [string, string][] = [
    ['Action', intent.verb],
    ['Target', intent.targetLabel ?? intent.args[0] ?? '(unspecified)'],
  ];

  // An empty string is a real observation — the field is blank — so it is shown
  // as "(empty)" rather than as a row with nothing after the label, which reads
  // like the card failed to fill it in.
  if (intent.before !== undefined && intent.before !== null) {
    rows.push(['Before', display(intent.before)]);
  }

  if (intent.after !== undefined && intent.after !== null) {
    rows.push(['After', display(intent.after)]);
  } else {
    // No value to set: show any arguments beyond the target, which is already
    // on its own row. Repeating the target as "Args" told the user nothing.
    const extra = intent.args.slice(2).join(' ');
    if (extra) rows.push(['Args', extra]);
  }

  const labelWidth = Math.max(...rows.map(([l]) => l.length));
  const valueWidth = Math.max(...rows.map(([, v]) => v.length));
  const innerWidth = labelWidth + 2 + valueWidth + 2; // "Label: value  "

  const top = '┌─ Confirmation required ' + '─'.repeat(Math.max(0, innerWidth - 22)) + '┐';
  const bot = '└' + '─'.repeat(top.length - 2) + '┘';
  const bodyWidth = top.length - 4; // inside the border

  const lines = rows.map(([label, value]) => {
    const cell = label.padEnd(labelWidth) + '  ' + value;
    return '│  ' + cell.padEnd(bodyWidth) + '│';
  });

  return [top, ...lines, bot].join('\n');
}

/** A blank value is a fact about the field, not a missing row. */
function display(value: unknown): string {
  const text = String(value);
  return text.trim() === '' ? '(empty)' : text;
}
