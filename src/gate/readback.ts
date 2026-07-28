import type { Channel } from '../channel/channel.js';

/**
 * Read one value back off the page, for the gate's before/after comparison.
 *
 * This is the "observe" half of judging a write, and it deliberately runs
 * through `channel.probe` rather than `channel.read`: the model did not ask for
 * this look, we took it. Keeping the two apart is what lets the audit trail
 * distinguish "the model observed" from "we verified".
 *
 * Only value-setting verbs have something to read back. `click` and `press`
 * change the page in ways no single field captures, so they report
 * `attempted: false` — an unverified success, never a failure. Inventing a
 * comparison for them would manufacture failures out of verbs that worked.
 */

/** Verbs whose effect is a value on one element, readable with `get value`. */
const VALUE_VERBS = new Set(['fill', 'type', 'select', 'clear']);

export interface Readback {
  /** False when this verb has no single readable value, or the probe failed. */
  attempted: boolean;
  value?: unknown;
}

/**
 * Read the current value of the element a write targets.
 *
 * A probe that cannot run returns `attempted: false`, not an empty value:
 * "we could not look" and "we looked and it is empty" are different
 * observations, and the judge classifies them differently.
 */
export async function readbackTarget(
  channel: Channel,
  command: readonly string[],
  signal?: AbortSignal,
): Promise<Readback> {
  const verb = command[0];
  const target = command[1];

  if (!verb || !target || !VALUE_VERBS.has(verb)) return { attempted: false };

  try {
    const outcome = await channel.probe(['get', 'value', target], signal);
    if (outcome.kind === 'refused') return { attempted: false };
    if (outcome.result.exitCode !== 0 && outcome.result.exitCode !== null) {
      return { attempted: false };
    }
    return { attempted: true, value: parseValue(outcome.result.stdout) };
  } catch {
    // Cancellation propagates as an abort elsewhere; anything else here means
    // the probe is unavailable, which is not evidence about the page.
    return { attempted: false };
  }
}

/**
 * Pull the value out of a probe response.
 *
 * Probes ask for `--json`, so the value normally arrives at `data.value`. The
 * plain-text fallback exists because a probe is verification, and verification
 * that breaks on an envelope change would report every write as unverified.
 */
function parseValue(stdout: string): unknown {
  const text = stdout.trim();
  if (!text) return '';

  try {
    const parsed = JSON.parse(stripBoundaries(text)) as {
      success?: boolean;
      data?: { value?: unknown };
    };
    if (parsed && typeof parsed === 'object' && parsed.data) {
      return parsed.data.value ?? '';
    }
  } catch {
    // Not JSON. Fall through to the raw text.
  }

  return stripBoundaries(text);
}

/**
 * Drop content-boundary markers. The channel wraps page-sourced output in them
 * so page text can never be mistaken for instructions; here the markers are
 * framing around a value we are about to compare, so they come off.
 */
function stripBoundaries(text: string): string {
  return text
    .split('\n')
    .filter((line) => !/^\s*(<{3,}|>{3,}|-{3,}\s*(begin|end))/i.test(line))
    .join('\n')
    .trim();
}
