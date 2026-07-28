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
 */
export function judge(
  command: readonly string[],
  result: ChannelResult,
  claim?: WriteClaim,
  readback?: { attempted: boolean; value?: unknown },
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

  return { ok: true, observed: firstLine(text) || 'the command reported success' };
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
