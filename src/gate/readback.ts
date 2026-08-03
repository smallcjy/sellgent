import type { ElementState, Perception } from '../perception/perception.js';

/**
 * Read one value back off the page, for the gate's before/after comparison.
 *
 * This is the "observe" half of judging a write. It runs through the perception
 * layer rather than reaching for the channel directly, so there is exactly one
 * place that knows how to ask the page what a field holds — the gate reads the
 * value before approval and again after execution, and those two reads have to
 * agree about what "the value" means or the comparison is meaningless.
 *
 * Two readbacks live here, because a page answers "what does this hold" two
 * different ways:
 *
 *   - `readbackTarget` — a **value**, for `fill` / `type` / `select` / `clear`.
 *   - `readbackState`  — a **state**, for `click` / `check` / `uncheck`.
 *
 * The second one was missing, and its absence was a hole in INVARIANTS #9
 * (a handler must not self-report success). A `click` fell out of `VALUE_VERBS`,
 * so the judge was handed `attempted: false` and returned
 * `ok: true, observed: "the command reported success"` — which is the exact
 * wording of a claim nothing checked. Measured against agent-browser 0.31.1: a
 * `fill` at an element that had been removed, and at one replaced by an
 * identical twin, both returned `{"success":true,"error":null}` and wrote
 * nothing. Upstream does not report a write that landed nowhere, so a verb with
 * no readback is a verb with no verification at all.
 *
 * Both fail open. "We could not look" is never evidence of failure, and a
 * readback that manufactured failures out of verbs that worked would be turned
 * off within a day.
 */

/** Verbs whose effect is a value on one element, readable with `get value`. */
const VALUE_VERBS = new Set(['fill', 'type', 'select', 'clear']);

/**
 * Verbs whose effect is a *state* on one element rather than a value.
 *
 * `press` is deliberately absent: it carries no target, so there is no element
 * whose state could be compared. `click` is here because it is the verb the
 * session data says is unverified 96 times in one task.
 */
const STATE_VERBS = new Set(['click', 'check', 'uncheck']);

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

/** What a state-changing verb's target read, or nothing readable. */
export interface StateReadback {
  /** False when the verb has no state to read, or the probe found none. */
  attempted: boolean;
  state?: ElementState;
}

/**
 * Read the observable state of the element a click-family verb targets.
 *
 * **Does not snapshot.** Measured against agent-browser 0.31.1: `snapshot` — and
 * `snapshot @ref` — rebinds every `@eN` to document order, so a snapshot taken
 * to verify a click would invalidate the refs the model is still holding. Held
 * refs survive DOM mutation and survive `get` / `is` reads; only a snapshot
 * moves them. So this reads the one target through per-element probes, which is
 * the only form of verification that does not cost the model its refs.
 *
 * `role` comes from the caller because the gate already resolved it for the
 * confirmation card. Passing it avoids a second lookup and keeps this to at most
 * one probe.
 *
 * Returns `attempted: false` for anything whose state cannot be named — a plain
 * button, a link, an anonymous div. Those are not failures: a button's own
 * properties do not change when clicking it opens a dialog, and judging it on
 * "nothing changed here" would fail every working button on the page.
 */
export async function readbackState(
  perception: Perception,
  command: readonly string[],
  role: string | undefined,
  signal?: AbortSignal,
): Promise<StateReadback> {
  const verb = command[0];
  const target = command[1];

  if (!verb || !target || !STATE_VERBS.has(verb)) return { attempted: false };

  try {
    const state = await perception.state(target, role, signal);
    return state ? { attempted: true, state } : { attempted: false };
  } catch {
    return { attempted: false };
  }
}
