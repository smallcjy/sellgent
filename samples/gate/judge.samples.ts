import { judge, type FailureClass, type WriteClaim } from '../../src/harness/gate/judge.js';
import type { ChannelResult } from '../../src/harness/channel/channel.js';

/**
 * Table-driven samples for the failure classifier.
 *
 * One of the two files CLAUDE.md keeps after unit tests retire, for the same
 * reason as `verbs.samples.ts`: a pure function whose edge cases are cheap to
 * enumerate and expensive to get wrong. Trace replay covers the loop around it;
 * it does not cover "which class does this exit code mean".
 *
 * Rows marked (observed) were produced by a real agent-browser 0.33.0 run
 * against `fixtures/pages/failure-modes.html`, not written from memory. The
 * readonly row is the one that motivated the whole file: exit 0, "✓ Done",
 * `success: true`, and the field silently blanked.
 */

interface Sample {
  name: string;
  command: string[];
  result: Partial<ChannelResult>;
  claim?: WriteClaim;
  readback?: { attempted: boolean; value?: unknown };
  /** null means "expected to pass". */
  expect: FailureClass | null;
}

const SAMPLES: Sample[] = [
  // ── Plain reads: exit 0, no claim, nothing to verify ──────────────────
  {
    name: 'read succeeds',
    command: ['get', 'title'],
    result: { exitCode: 0, stdout: 'Failure modes' },
    expect: null,
  },
  {
    name: 'snapshot succeeds',
    command: ['snapshot', '-i'],
    result: { exitCode: 0, stdout: '- textbox "Price" [ref=e2]: 5999' },
    expect: null,
  },

  // ── location: the ref does not resolve ───────────────────────────────
  {
    name: 'unknown ref (observed)',
    command: ['get', 'value', '@e99'],
    result: { exitCode: 1, stderr: '✗ Unknown ref: e99' },
    expect: 'location',
  },
  {
    name: 'invalid ref wording',
    command: ['click', '@e7'],
    result: { exitCode: 1, stderr: 'Invalid ref: e7' },
    expect: 'location',
  },

  // ── perception: never found it ───────────────────────────────────────
  {
    name: 'no element matched',
    command: ['click', '#missing'],
    result: { exitCode: 1, stderr: '✗ No element matches selector "#missing"' },
    expect: 'perception',
  },
  {
    name: 'element not found',
    command: ['get', 'text', '.total'],
    result: { exitCode: 1, stderr: 'Element not found' },
    expect: 'perception',
  },
  {
    name: 'wait timed out',
    command: ['wait', 'text', 'Saved'],
    result: { exitCode: 1, stderr: '✗ Timed out after 5000ms waiting for text "Saved"' },
    expect: 'perception',
  },

  // ── execution: found, not actionable ─────────────────────────────────
  {
    name: 'covered by overlay (observed)',
    command: ['click', '@e3'],
    result: {
      exitCode: 1,
      stderr:
        "✗ Element '@e3' is covered by <div.veil> at its click point, so the " +
        'input would land on that element instead.',
    },
    expect: 'execution',
  },
  {
    name: 'disabled control',
    command: ['click', '@e5'],
    result: { exitCode: 1, stderr: '✗ Element is disabled' },
    expect: 'execution',
  },
  {
    name: 'not visible',
    command: ['fill', '@e4', '10'],
    result: { exitCode: 1, stderr: '✗ Element is not visible' },
    expect: 'execution',
  },
  {
    name: 'unrecognised error falls back to execution',
    command: ['press', 'Enter'],
    result: { exitCode: 1, stderr: '✗ Something upstream has not said before' },
    expect: 'execution',
  },

  // ── The silent case: exit 0 and the page disagrees ───────────────────
  {
    name: 'write landed',
    command: ['fill', '@e6', 'hello'],
    result: { exitCode: 0, stdout: '✓ Done' },
    claim: { target: '@e6', before: '', after: 'hello' },
    readback: { attempted: true, value: 'hello' },
    expect: null,
  },
  {
    name: 'readonly field: reported success, value unchanged',
    command: ['fill', '@e5', '5499'],
    result: { exitCode: 0, stdout: '✓ Done' },
    claim: { target: '@e5', before: '5999', after: '5499' },
    readback: { attempted: true, value: '5999' },
    expect: 'execution',
  },
  {
    name: 'readonly field blanked by the fill (observed)',
    command: ['fill', '@e2', '5499'],
    result: { exitCode: 0, stdout: '✓ Done' },
    claim: { target: '@e2', before: '5999', after: '5499' },
    readback: { attempted: true, value: '' },
    expect: 'intent',
  },
  {
    name: 'page moved to a third value nobody approved',
    command: ['fill', '@e2', '5499'],
    result: { exitCode: 0, stdout: '✓ Done' },
    claim: { target: '@e2', before: '5999', after: '5499' },
    readback: { attempted: true, value: '54995999' },
    expect: 'intent',
  },
  {
    name: 'whitespace and number/string differences are not failures',
    command: ['fill', '@e2', '5499'],
    result: { exitCode: 0, stdout: '✓ Done' },
    claim: { target: '@e2', before: '5999', after: '5499' },
    readback: { attempted: true, value: ' 5499 ' },
    expect: null,
  },
  {
    name: 'null readback equals a cleared field, not unknown',
    command: ['fill', '@e2', '5499'],
    result: { exitCode: 0, stdout: '✓ Done' },
    claim: { target: '@e2', before: '', after: '5499' },
    readback: { attempted: true, value: null },
    expect: 'execution',
  },

  // ── Not verifiable is not the same as failed ─────────────────────────
  {
    name: 'probe could not run: unverified success, not a failure',
    command: ['fill', '@e2', '5499'],
    result: { exitCode: 0, stdout: '✓ Done' },
    claim: { target: '@e2', before: '5999', after: '5499' },
    readback: { attempted: false },
    expect: null,
  },
  {
    name: 'verb sets no value: nothing to compare',
    command: ['click', '@e3'],
    result: { exitCode: 0, stdout: '✓ Done' },
    claim: { target: '@e3', before: null, after: undefined },
    readback: { attempted: true, value: null },
    expect: null,
  },
];

export interface SampleFailure {
  name: string;
  expected: FailureClass | null;
  actual: FailureClass | null;
}

/** Empty means every row matched. */
export function failingSamples(): SampleFailure[] {
  const failures: SampleFailure[] = [];

  for (const s of SAMPLES) {
    const verdict = judge(
      s.command,
      { exitCode: 0, stdout: '', stderr: '', ...s.result },
      s.claim,
      s.readback,
    );
    const actual = verdict.ok ? null : verdict.failure;
    if (actual !== s.expect) {
      failures.push({ name: s.name, expected: s.expect, actual });
    }
  }

  return failures;
}

export const sampleCount = SAMPLES.length;

function check(): void {
  const failures = failingSamples();
  for (const failure of failures) {
    console.error(
      `FAIL  ${failure.name}\n` +
        `      expected: ${failure.expected ?? 'pass'}\n` +
        `      got:      ${failure.actual ?? 'pass'}`,
    );
  }

  console.log(`\n${sampleCount - failures.length} passed, ${failures.length} failed`);
  process.exitCode = failures.length === 0 ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  check();
}
