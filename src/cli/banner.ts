/**
 * CLI banner: browser mascot + branding + hints.
 *
 * The mascot is a browser window with a face — three traffic-light dots in the
 * title bar, a separator, then eyes and a smile. It reads as a browser at a
 * glance, and the anthropomorphism signals "an agent that uses the browser".
 *
 * Narrow terminals (< 50 cols) degrade to a single-glyph icon + wordmark.
 */

import { stdout } from 'node:process';
import { bold, cyan, dim, gray, glyph, visibleWidth } from './style.js';
import pkg from '../../package.json' assert { type: 'json' };

const VERSION = `v${pkg.version}`;

/** The browser mascot (5 rows). Cyan when colour is on, plain otherwise. */
const MASCOT = [
  '╭─────────╮',
  '│ ○ ○ ○   │',
  '├─────────┤',
  '│ ◉  ‿  ◉ │',
  '╰─────────╯',
].map(cyan);

/** Width of the mascot (in terminal columns). */
const MASCOT_WIDTH = visibleWidth(MASCOT[0]);

/**
 * Render the full banner.
 *
 * @param permissionLines Pre-formatted permission-level bullet(s). Passed in
 *   rather than built here because the CLI owns the permission adapter and
 *   the colour rules (`full-access` is yellow, others are dim).
 */
export function renderBanner(permissionLines: string[]): string {
  const cols = stdout.columns ?? 80;

  // Narrow terminal: fallback to single-glyph + wordmark.
  if (cols < 50) {
    return [
      '',
      `  ${cyan('◉')} ${bold(cyan('sellgent'))}  ${gray(VERSION)}`,
      ...permissionLines,
      '',
      dim(`  ${glyph.prompt} Ctrl+C interrupts; /permission to change confirm level; exit / quit to leave.`),
      '',
    ].join('\n');
  }

  // Full layout: mascot on the left, text on the right, vertically centered.
  const lines: string[] = [''];

  for (let r = 0; r < MASCOT.length; r++) {
    const mascotRow = MASCOT[r] + ' '.repeat(MASCOT_WIDTH - visibleWidth(MASCOT[r]));
    let textRow = '';

    // Center the wordmark + version on the mascot's middle row.
    if (r === 2) {
      textRow = `   ${bold(cyan('sellgent'))}  ${gray(VERSION)}`;
    } else if (r === 3) {
      textRow = `   ${dim('Say it. It clicks.')}`;
    }

    lines.push('  ' + mascotRow + textRow);
  }

  lines.push('');
  lines.push(...permissionLines);
  lines.push('');
  lines.push(dim(`  ${glyph.prompt} Ctrl+C interrupts a running task; press again while idle to exit.`));
  lines.push(dim(`  ${glyph.prompt} /permission to change what gets confirmed.`));
  lines.push(dim(`  ${glyph.prompt} Type exit / quit to leave.`));
  lines.push('');

  return lines.join('\n');
}
