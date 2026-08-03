import type { ChannelResult } from '../channel/channel.js';

/**
 * The fourth beat of the loop: observe → decide → act → **judge**.
 *
 * Without this, every way a step can go wrong looks the same to the model: a
 * blob of text it has to re-derive meaning from each round. A blind retry is
 * still blind, so failures accumulate instead of converging.
 *
 * The four classes are not severity levels. They are four *different next
 * steps*, and getting the class wrong means retrying in a way that cannot work:
 *
 *   perception — the target was never found. Look differently (full snapshot,
 *                scroll, wait). Re-sending the same command cannot help.
 *   location   — found, but the ref does not resolve. Re-snapshot for fresh
 *                refs. Retrying the stale `@e4` cannot help.
 *   execution  — the command ran and the page did not change the way it must
 *                have if the command had worked. Change approach, not repetition.
 *   intent     — the page *did* change, and it is not what was asked for.
 *                **Stop. Do not self-correct.** Something was already altered.
 *
 * That last one is the reason this file exists. It is the only class where the
 * right move is to hand control back to the user, and it is invisible to a
 * caller that only looks at exit codes: the readonly-field case exits 0, prints
 * "✓ Done", reports `"success": true` — and blanks the field.
 */

export type FailureClass = 'perception' | 'location' | 'execution' | 'intent';

export type Verdict =
  | { ok: true; observed: string }
  | { ok: false; failure: FailureClass; observed: string; nextStep: string };

/** What a write claimed it would do, carried over from the approval credential. */
export interface WriteClaim {
  /** The element the write targeted, e.g. "@e2". */
  target?: string | undefined;
  /** The value the field held before the write, as read back from the page. */
  before?: unknown;
  /** The value the write was approved to set. */
  after?: unknown;
}

/**
 * Judge a command that has already run.
 *
 * `readback` is the value the target holds *after* the command, read from the
 * page by an internal probe. It is `undefined` when no readback applies (the
 * verb sets no value) or when the probe itself could not run — and those two
 * cases are deliberately not merged: "we looked and it is empty" is an
 * execution failure, while "we could not look" is not a failure at all, only
 * an unverified success. Reporting the second as the first would invent bugs.
 *
 * `stateChange` is the same idea for the verbs that set no value: a control's
 * observable state on both sides of a `click`. It exists because the upstream
 * browser reports `{"success":true,"error":null}` for a write that landed
 * nowhere — measured, not inferred — so for clicks, exit 0 was the *only*
 * evidence and INVARIANTS #9 was unmet on every one of them.
 */
export function judge(
  command: readonly string[],
  result: ChannelResult,
  claim?: WriteClaim,
  readback?: { attempted: boolean; value?: unknown },
  stateChange?: StateChange,
): Verdict {
  const failed = result.exitCode !== 0 && result.exitCode !== null;
  const text = `${result.stdout}\n${result.stderr}`;

  // A non-zero exit means the browser refused to act, and it says why. Its
  // wording is more specific than anything reconstructable here, so the class
  // is derived from it and the message is passed through rather than replaced.
  if (failed) return classifyError(command, text);

  // Exit 0 from here down. The command claims it worked; the page decides.
  if (claim && readback?.attempted) {
    return judgeReadback(command, claim, readback.value);
  }

  // No value to compare, but a control state that can be. Only reached for the
  // click family on a stateful control — see `readbackState`.
  if (stateChange?.attempted) {
    return judgeStateChange(command, stateChange);
  }

  return { ok: true, observed: firstLine(text) || 'the command reported success' };
}

/**
 * A control's observable state before and after a click-family verb.
 *
 * `attempted` is false whenever this cannot decide anything: the verb has no
 * state to read, the target is not a stateful control, or either probe failed.
 * The two states are only ever compared when both were actually read.
 */
/**
 * What a click-family verb can be judged on: one control's readable state.
 *
 * Only the two dimensions a per-element probe can answer without snapshotting —
 * `is checked` and `aria-expanded`. Both optional, because "this element has no
 * checked state" and `checked: false` are different observations and merging
 * them would let a failure be reported that was never seen.
 */
export type ClickableState = { checked?: boolean; expanded?: boolean };

export interface StateChange {
  attempted: boolean;
  /** The role that made this judgeable, for the message. */
  role?: string;
  before?: ClickableState;
  after?: ClickableState;
}

/**
 * Did the click do anything to the control it targeted?
 *
 * Three outcomes, and the middle one is the one exit 0 cannot reveal:
 *
 *   state changed          → it landed.
 *   state identical        → the click was accepted and ignored. **execution.**
 *   `check`/`uncheck` off  → the verb names the state it wanted; it is not that.
 *
 * Deliberately narrow. This runs only on roles that carry state a click is
 * *supposed* to move (checkbox, radio, switch, combobox, a control with
 * `aria-expanded`). A click on a plain button changes the page somewhere else —
 * opening a dialog, submitting a form — and nothing about the button itself is
 * evidence either way, so it stays unverified rather than being called a
 * failure. Manufacturing failures out of verbs that worked is the specific
 * mistake this file's header warns about.
 */
function judgeStateChange(
  command: readonly string[],
  change: StateChange,
): Verdict {
  const verb = command[0]!;
  const target = command[1] ?? 'the target';
  const before = change.before ?? {};
  const after = change.after ?? {};

  // `check` and `uncheck` name the state they want, so they are judged against
  // it rather than against "something moved". A `check` on an already-checked
  // box is a no-op that correctly ends up checked — the page is as asked.
  if (verb === 'check' || verb === 'uncheck') {
    const want = verb === 'check';
    if (after.checked === undefined) {
      return { ok: true, observed: `${target} was ${verb}ed; its state could not be read back` };
    }
    if (after.checked === want) {
      return { ok: true, observed: `${target} is now ${want ? 'checked' : 'unchecked'}, as approved` };
    }
    return {
      ok: false,
      failure: 'execution',
      observed:
        `The command reported success, but ${target} is still ` +
        `${after.checked ? 'checked' : 'unchecked'} instead of ${want ? 'checked' : 'unchecked'}`,
      nextStep:
        'The page accepted the command and ignored it. The control may be ' +
        'disabled, covered by an overlay, or driven by a label elsewhere. ' +
        'Snapshot the area and look for what actually toggles it; do not resend.',
    };
  }

  if (sameState(before, after)) {
    return {
      ok: false,
      failure: 'execution',
      observed:
        `The command reported success, but ${target} did not change: ` +
        `it still reads ${describeState(after)}`,
      nextStep:
        'The click was accepted and had no effect on its target. Something is ' +
        'blocking it — an overlay on top, a disabled control, or a handler that ' +
        'needs the element scrolled into view first. Deal with that rather than ' +
        'resending the same click.',
    };
  }

  return {
    ok: true,
    observed: `${target} changed from ${describeState(before)} to ${describeState(after)}`,
  };
}

/**
 * Same on every dimension that was readable on both sides.
 *
 * A dimension only decides when both sides have it. `state()` populates exactly
 * one field per call, so in practice one dimension decides and the rest are
 * absent — and absent must not read as equal-by-default on a dimension that was
 * never measured.
 */
function sameState(a: ClickableState, b: ClickableState): boolean {
  if (a.checked !== undefined && b.checked !== undefined && a.checked !== b.checked) return false;
  if (a.expanded !== undefined && b.expanded !== undefined && a.expanded !== b.expanded) return false;
  return true;
}

/** A control's state in the words a refusal can use. */
function describeState(s: ClickableState): string {
  const parts: string[] = [];
  if (s.checked !== undefined) parts.push(s.checked ? 'checked' : 'unchecked');
  if (s.expanded !== undefined) parts.push(s.expanded ? 'open' : 'closed');
  return parts.length > 0 ? parts.join(', ') : '(no readable state)';
}

/**
 * Classify a non-zero exit using the browser's own error text.
 *
 * These patterns track upstream's wording. When it changes, this drifts toward
 * 'execution' — the generic class whose advice ("look again, try another way")
 * is wrong for no one, rather than a specific class whose advice would be.
 */
function classifyError(command: readonly string[], text: string): Verdict {
  const lower = text.toLowerCase();
  const observed = `The browser refused to act: ${
    firstLine(text) || 'it failed without a message'
  }`;

  // A ref that is not in the current snapshot. The snapshot moved on.
  if (lower.includes('unknown ref') || lower.includes('invalid ref')) {
    return {
      ok: false,
      failure: 'location',
      observed,
      nextStep:
        'That element reference is not valid for the current page. Take a new ' +
        '["snapshot","-i"] and use the refs it returns. Do not resend the old ref.',
    };
  }

  // Nothing matched the selector, or the wait for it expired.
  if (
    lower.includes('no element') ||
    lower.includes('not found') ||
    lower.includes('no match') ||
    lower.includes('timeout') ||
    lower.includes('timed out')
  ) {
    return {
      ok: false,
      failure: 'perception',
      observed,
      nextStep:
        'The target was not found. Observe differently rather than repeating: ' +
        'take a full ["snapshot"], scroll to bring it into view, or wait for it ' +
        'with ["wait","text","..."]. Confirm it exists before acting again.',
    };
  }

  // Present but not actionable: covered, disabled, detached, out of view.
  if (
    lower.includes('covered by') ||
    lower.includes('not visible') ||
    lower.includes('disabled') ||
    lower.includes('not enabled') ||
    lower.includes('detached') ||
    lower.includes('outside the viewport') ||
    lower.includes('not clickable')
  ) {
    return {
      ok: false,
      failure: 'execution',
      observed,
      nextStep:
        'The element exists but could not be acted on in its current state. The ' +
        'message above says what blocked it — deal with that first (dismiss the ' +
        'overlay, scroll it into view, satisfy what disables it), then act again.',
    };
  }

  return {
    ok: false,
    failure: 'execution',
    observed,
    nextStep:
      `["${command[0]}"] did not succeed. Read the message above, then take a ` +
      'new snapshot to see the current state before choosing a different approach.',
  };
}

/**
 * Compare what the page holds now against what the write was approved to set.
 *
 * This is where a silent failure becomes visible. Three outcomes, and the
 * middle one is the one no exit code reveals:
 *
 *   readback == after   → it landed.
 *   readback == before  → nothing changed; the command was accepted and ignored.
 *   readback == neither → the page moved somewhere nobody approved. **intent.**
 */
function judgeReadback(
  command: readonly string[],
  claim: WriteClaim,
  value: unknown,
): Verdict {
  const target = claim.target ?? command[1] ?? 'the target';
  const now = norm(value);
  const want = norm(claim.after);
  const was = norm(claim.before);

  if (want === undefined) {
    return { ok: true, observed: `${target} now reads ${show(now)}` };
  }

  if (now === want) {
    return { ok: true, observed: `${target} now reads ${show(now)}, as approved` };
  }

  if (was !== undefined && now === was) {
    return {
      ok: false,
      failure: 'execution',
      observed:
        `The command reported success, but the page did not change: ${target} ` +
        `still reads ${show(was)} instead of ${show(want)}`,
      nextStep:
        'The page accepted the command and ignored it. The field may be ' +
        'readonly, disabled, or driven by another control. Snapshot the area ' +
        'and look for what actually sets this value; do not resend the command.',
    };
  }

  // Neither the old value nor the approved one. Something changed, and it is
  // not what the user agreed to — the field may have been cleared or rewritten.
  // Correcting this without asking would compound an unapproved change.
  return {
    ok: false,
    failure: 'intent',
    observed:
      `The command reported success, but ${target} now reads ${show(now)} — ` +
      `neither the previous ${show(was)} nor the approved ${show(want)}`,
    nextStep:
      'The page changed in a way the user did not approve. Do not try to fix ' +
      'it yourself. Report exactly what the field reads now versus what was ' +
      'approved, and ask the user how to proceed.',
  };
}

/**
 * Normalise a value for comparison.
 *
 * Empty string and null collapse to `''` on purpose: a cleared field and an
 * absent value are the same observation about the page, and treating them
 * differently would split one failure into two classes.
 */
function norm(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (value === null) return '';
  return String(value).trim();
}

function show(value: string | undefined): string {
  if (value === undefined) return '(unknown)';
  return value === '' ? '(empty)' : `"${value}"`;
}

function firstLine(text: string): string {
  return (
    text
      .split('\n')
      .map((line) => line.replace(/^[✗✓]\s*/, '').trim())
      .find((line) => line.length > 0) ?? ''
  );
}

/**
 * Render a verdict for the model.
 *
 * The failure class is named in the text because the class *is* the guidance:
 * a model told "this was a location failure, re-snapshot" behaves differently
 * from one handed the same prose without the label.
 */
export function renderVerdict(verdict: Verdict): string {
  if (verdict.ok) return `Verified: ${sentence(verdict.observed)}`;
  return [
    sentence(verdict.observed),
    `This is ${article(verdict.failure)} ${verdict.failure} failure.`,
    verdict.nextStep,
  ].join('\n');
}

/** End with exactly one period, so passed-through browser text does not double it. */
function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function article(failure: FailureClass): string {
  return failure === 'execution' || failure === 'intent' ? 'an' : 'a';
}
