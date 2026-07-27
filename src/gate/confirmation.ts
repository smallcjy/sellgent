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

  if (intent.before !== undefined && intent.before !== null) {
    rows.push(['Before', String(intent.before)]);
  }

  if (intent.after !== undefined && intent.after !== null) {
    rows.push(['After', String(intent.after)]);
  } else if (intent.args.length > 1) {
    // Best effort: show remaining args as context when no structured value.
    rows.push(['Args', intent.args.slice(1).join(' ')]);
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
