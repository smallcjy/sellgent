/**
 * Table-driven samples for observationKey classification.
 *
 * Silent failure mode: misclassifying collapsibility silently loses information or
 * sends dead refs to the model. Same class of risk as the verb classifier in
 * verbs.samples.ts, so this gets the same treatment: a samples file.
 *
 * Each sample: [argv, expectedKey | undefined].
 *   - undefined = this command does NOT produce a collapsible observation.
 *   - string = the identity key; observations with the same key supersede each other.
 */

import { observationKey } from '../../src/harness/session/session.js';

const SAMPLES: ReadonlyArray<[argv: readonly string[], expected: string | undefined]> = [
  // Collapsible page-rendering reads
  [['snapshot'], 'snapshot'],
  [['snapshot', '-i'], 'snapshot'], // flags ignored
  [['snapshot', '--interactive'], 'snapshot'],
  [['read'], 'read'],
  [['read', '@e5'], 'read @e5'], // target participates
  [['diff', 'snapshot'], 'diff snapshot'],
  [['get', 'text'], 'get text'],
  [['get', 'text', '@e5'], 'get text @e5'],
  [['get', 'text', '@e9'], 'get text @e9'], // different target = different key
  [['get', 'html'], 'get html'],
  [['get', 'html', '@e5'], 'get html @e5'],
  [['get', 'value', '@e2'], 'get value @e2'],

  // Small factual reads: NOT collapsible
  [['get', 'url'], undefined],
  [['get', 'title'], undefined],
  [['is', 'visible', '@e5'], undefined],
  [['console', 'logs'], undefined],
  [['errors'], undefined],

  // Navigation: NOT collapsible (small, factual)
  [['open', 'https://example.com'], undefined],
  [['goto', 'products/12345'], undefined],
  [['navigate', 'back'], undefined],

  // Writes: NEVER collapsible (historical facts, not page versions)
  [['click', '@e5'], undefined],
  [['fill', '@e2', '5499'], undefined],
  [['type', '@e3', 'iPhone'], undefined],
  [['press', 'Enter'], undefined],

  // Unrecognized or empty: NOT collapsible (朝「保留」失败)
  [['unknown-verb'], undefined],
  [[], undefined],
];

function check() {
  let passed = 0;
  let failed = 0;

  for (const [argv, expected] of SAMPLES) {
    const actual = observationKey(argv);
    const match = actual === expected;
    if (!match) {
      console.error(
        `FAIL  ${JSON.stringify(argv)}\n` +
          `      expected: ${expected === undefined ? 'undefined' : `"${expected}"`}\n` +
          `      got:      ${actual === undefined ? 'undefined' : `"${actual}"`}`,
      );
      failed++;
    } else {
      passed++;
    }
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed === 0 ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  check();
}
