import type { Perception } from '../perception/perception.js';

/**
 * Read one value back off the page, for the gate's before/after comparison.
 *
 * This is the "observe" half of judging a write. It runs through the perception
 * layer rather than reaching for the channel directly, so there is exactly one
 * place that knows how to ask the page what a field holds — the gate reads the
 * value before approval and again after execution, and those two reads have to
 * agree about what "the value" means or the comparison is meaningless.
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
  perception: Perception,
  command: readonly string[],
  signal?: AbortSignal,
): Promise<Readback> {
  const verb = command[0];
  const target = command[1];

  if (!verb || !target || !VALUE_VERBS.has(verb)) return { attempted: false };

  try {
    const observation = await perception.value(target, signal);
    if (observation.exitCode !== 0 && observation.exitCode !== null) {
      return { attempted: false };
    }
    return { attempted: true, value: observation.text };
  } catch {
    // Cancellation propagates as an abort elsewhere; anything else here means
    // the probe is unavailable, which is not evidence about the page.
    return { attempted: false };
  }
}
