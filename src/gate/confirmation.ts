import * as readline from 'node:readline';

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

export type ConfirmationResult = 'approved' | 'rejected' | 'timed_out';

const APPROVAL_TIMEOUT_MS = 60_000;

/**
 * Print a confirmation card to stdout and wait for the user's response.
 *
 * Returns 'approved' / 'rejected' / 'timed_out'. Never throws.
 */
export async function askConfirmation(intent: WriteIntent): Promise<ConfirmationResult> {
  const card = renderCard(intent);
  process.stdout.write('\n' + card + '\n');

  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: false,
    });

    let answered = false;

    const timer = setTimeout(() => {
      if (answered) return;
      answered = true;
      rl.close();
      process.stdout.write('\n⏱  No response — action cancelled.\n');
      resolve('timed_out');
    }, APPROVAL_TIMEOUT_MS);

    rl.question('  Approve? [y/N] ', (answer) => {
      if (answered) return;
      answered = true;
      clearTimeout(timer);
      rl.close();
      const yes = answer.trim().toLowerCase() === 'y';
      process.stdout.write(yes ? '  ✓ Approved.\n' : '  ✗ Rejected.\n');
      resolve(yes ? 'approved' : 'rejected');
    });

    // Handle stdin close (e.g. piped input ends)
    rl.on('close', () => {
      if (answered) return;
      answered = true;
      clearTimeout(timer);
      resolve('rejected');
    });
  });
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
