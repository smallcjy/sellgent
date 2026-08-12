import {
  classifySensitivity,
  type WriteSensitivity,
  type SensitivityReason,
} from '../../src/harness/gate/sensitivity.js';

/**
 * Table-driven samples for the sensitivity classifier.
 *
 * The third sample file, and it exists for the same reason as the first two: a
 * silent failure mode that trace replay cannot catch. At `accept-writes`, a
 * "Pay now" button misclassified as ordinary executes with nobody asked, and the
 * trace shows a clean run — because from the trace's point of view nothing went
 * wrong. Only a table of inputs catches that.
 *
 * Inputs left, expectation right. Add a row when adding a word.
 */

export interface SensitivitySample {
  verb: string;
  args: readonly string[];
  targetLabel?: string;
  expected: WriteSensitivity;
  expectedReason?: SensitivityReason;
  /** Only where the answer would otherwise look wrong. */
  note?: string;
}

export const SENSITIVITY_SAMPLES: readonly SensitivitySample[] = [
  // ── ordinary: the 90% case, and the whole reason accept-writes exists ──
  { verb: 'fill', args: ['fill', '@e2', '5499'], targetLabel: 'Price', expected: 'ordinary' },
  { verb: 'fill', args: ['fill', '@e6', 'blue cotton'], targetLabel: 'Description', expected: 'ordinary' },
  { verb: 'click', args: ['click', '@e3'], targetLabel: 'Save', expected: 'ordinary' },
  { verb: 'click', args: ['click', '@e3'], targetLabel: 'Publish', expected: 'ordinary' },
  { verb: 'select', args: ['select', '@e7', 'Large'], targetLabel: 'Size', expected: 'ordinary' },
  { verb: 'check', args: ['check', '@e9'], targetLabel: 'Track quantity', expected: 'ordinary' },
  { verb: 'press', args: ['press', 'Enter'], expected: 'ordinary', note: 'no target at all' },
  { verb: 'type', args: ['type', '@e4', 'hello'], targetLabel: 'Search', expected: 'ordinary' },
  { verb: 'upload', args: ['upload', '@e3', './photo.png'], targetLabel: 'Product image', expected: 'ordinary' },
  { verb: 'click', args: ['click', '@e3'], expected: 'ordinary', note: 'unresolved label: cannot claim sensitive' },

  // ── payment ──
  { verb: 'click', args: ['click', '@e8'], targetLabel: 'Pay now', expected: 'sensitive', expectedReason: 'payment' },
  { verb: 'click', args: ['click', '@e8'], targetLabel: 'Complete purchase', expected: 'sensitive', expectedReason: 'payment' },
  { verb: 'click', args: ['click', '@e8'], targetLabel: 'Checkout', expected: 'sensitive', expectedReason: 'payment' },
  { verb: 'click', args: ['click', '@e8'], targetLabel: '确认支付', expected: 'sensitive', expectedReason: 'payment' },
  { verb: 'click', args: ['click', '@e8'], targetLabel: 'Issue refund', expected: 'sensitive', expectedReason: 'payment' },
  { verb: 'click', args: ['click', 'text=Pay now'], expected: 'sensitive', expectedReason: 'payment', note: 'selector names its own target' },

  // ── deletion ──
  { verb: 'click', args: ['click', '@e5'], targetLabel: 'Delete product', expected: 'sensitive', expectedReason: 'deletion' },
  { verb: 'click', args: ['click', '@e5'], targetLabel: '删除商品', expected: 'sensitive', expectedReason: 'deletion' },
  { verb: 'click', args: ['click', '@e5'], targetLabel: 'Remove from store', expected: 'sensitive', expectedReason: 'deletion' },
  { verb: 'click', args: ['click', '@e5'], targetLabel: 'Deactivate account', expected: 'sensitive', expectedReason: 'deletion' },

  // ── credential ──
  { verb: 'fill', args: ['fill', '@e1', 'hunter2'], targetLabel: 'Password', expected: 'sensitive', expectedReason: 'credential' },
  { verb: 'fill', args: ['fill', '@e1', '123456'], targetLabel: 'Verification code', expected: 'sensitive', expectedReason: 'credential' },
  { verb: 'fill', args: ['fill', '@e1', '123'], targetLabel: 'CVV', expected: 'sensitive', expectedReason: 'credential' },
  { verb: 'fill', args: ['fill', '@e1', '4111111111111111'], targetLabel: 'Card number', expected: 'sensitive', expectedReason: 'credential' },
  { verb: 'fill', args: ['fill', '@e1', '888888'], targetLabel: '短信验证码', expected: 'sensitive', expectedReason: 'credential' },

  // ── the value is not the signal ──
  // Typing the word into a free-text field is not the action the word names.
  // Treating it as one would train the user to dismiss strong confirmations,
  // which is worse than not having them.
  {
    verb: 'fill',
    args: ['fill', '@e6', 'delete this line before publishing'],
    targetLabel: 'Internal note',
    expected: 'ordinary',
    note: 'the value says delete; the target is a note field',
  },
  {
    verb: 'fill',
    args: ['fill', '@e6', 'password reset instructions'],
    targetLabel: 'Email body',
    expected: 'ordinary',
  },

  // ── sensitive by verb, whatever it points at ──
  { verb: 'cookies', args: ['cookies', 'set', 'session=abc'], expected: 'sensitive', expectedReason: 'session-identity' },
  { verb: 'storage', args: ['storage', 'clear'], expected: 'sensitive', expectedReason: 'session-identity' },
  { verb: 'state', args: ['state', 'load', './auth.json'], expected: 'sensitive', expectedReason: 'session-identity' },
  { verb: 'auth', args: ['auth', 'basic', 'user', 'pw'], expected: 'sensitive', expectedReason: 'credential' },
];

/** Rows whose actual classification differs from the expectation. */
export function failingSensitivitySamples(): Array<{
  sample: SensitivitySample;
  actual: WriteSensitivity;
  actualReason?: SensitivityReason;
}> {
  return SENSITIVITY_SAMPLES.flatMap((sample) => {
    const verdict = classifySensitivity({
      verb: sample.verb,
      args: sample.args,
      ...(sample.targetLabel !== undefined ? { targetLabel: sample.targetLabel } : {}),
    });
    const levelOk = verdict.level === sample.expected;
    const reasonOk =
      sample.expectedReason === undefined || verdict.reason === sample.expectedReason;
    if (levelOk && reasonOk) return [];
    return [
      {
        sample,
        actual: verdict.level,
        ...(verdict.reason ? { actualReason: verdict.reason } : {}),
      },
    ];
  });
}

function check(): void {
  const failures = failingSensitivitySamples();
  for (const { sample, actual, actualReason } of failures) {
    console.error(
      `FAIL  ${sample.verb} ${JSON.stringify(sample.args)}\n` +
        `      expected: ${sample.expected}${sample.expectedReason ? ` (${sample.expectedReason})` : ''}\n` +
        `      got:      ${actual}${actualReason ? ` (${actualReason})` : ''}`,
    );
  }

  console.log(
    `\n${SENSITIVITY_SAMPLES.length - failures.length} passed, ${failures.length} failed`,
  );
  process.exitCode = failures.length === 0 ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  check();
}
