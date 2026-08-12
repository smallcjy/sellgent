import { classify, type VerbClass } from '../../src/harness/channel/verbs.js';

/**
 * Table-driven samples for the write-verb classifier.
 *
 * One of the two sample files that survive the retirement of unit tests. This
 * function's failure mode is silent — misclassify a write as a read and it
 * executes with no card and no audit line — and trace replay cannot catch it,
 * because a trace only contains commands that were actually issued.
 *
 * Inputs on the left, expectation on the right. Add a row when adding a verb.
 */

export interface VerbSample {
  argv: readonly string[];
  expected: VerbClass;
  /** Only where the answer would otherwise look wrong. */
  note?: string;
}

export const VERB_SAMPLES: readonly VerbSample[] = [
  // ── reads ──
  { argv: ['snapshot'], expected: 'read' },
  { argv: ['snapshot', '-i'], expected: 'read' },
  { argv: ['get', 'title'], expected: 'read' },
  { argv: ['get', 'value', '@e4'], expected: 'read' },
  { argv: ['is', 'visible', '@e2'], expected: 'read' },
  { argv: ['wait', 'text', 'Saved'], expected: 'read' },
  { argv: ['diff', 'snapshot'], expected: 'read' },
  { argv: ['screenshot'], expected: 'read', note: 'writes a local file, not the account' },
  { argv: ['tab', 'list'], expected: 'read' },

  // ── navigation reads ──
  // Reading a different page is still reading. Gating navigation would mean the
  // agent cannot reach a page at all, so no read task could complete without
  // approval — which is the opposite of the blast-radius line in PRODUCT.md.
  { argv: ['open', 'https://example.com'], expected: 'read' },
  { argv: ['goto', 'https://example.com/products'], expected: 'read' },
  { argv: ['back'], expected: 'read' },
  { argv: ['forward'], expected: 'read' },
  { argv: ['reload'], expected: 'read' },
  { argv: ['scroll', 'down'], expected: 'read' },
  { argv: ['hover', '@e2'], expected: 'read', note: 'how menus are discovered; commits nothing' },
  { argv: ['focus', '@e4'], expected: 'read' },
  { argv: ['tab', 'new'], expected: 'read' },
  { argv: ['tab', 'select', '2'], expected: 'read' },

  // ── writes ──
  { argv: ['click', '@e2'], expected: 'write' },
  { argv: ['fill', '@e4', '5499'], expected: 'write' },
  { argv: ['type', '@e4', 'hello'], expected: 'write' },
  { argv: ['press', 'Enter'], expected: 'write' },
  { argv: ['select', '@e7', 'Large'], expected: 'write' },
  { argv: ['check', '@e9'], expected: 'write' },
  { argv: ['upload', '@e3', './a.png'], expected: 'write' },
  { argv: ['close'], expected: 'write' },
  { argv: ['cookies', 'set', 'a=b'], expected: 'write' },
  { argv: ['storage', 'clear'], expected: 'write' },
  { argv: ['state', 'load', 'saved'], expected: 'write', note: 'replaces the whole session identity' },
  { argv: ['offline', 'true'], expected: 'write', note: 'changes what later reads report' },
  { argv: ['headers', 'set', 'X-A: 1'], expected: 'write' },
  { argv: ['highlight', '@e2'], expected: 'write', note: 'injects into the page; only the gate should call it' },

  // ── read verbs whose other subforms mutate ──
  { argv: ['tab', 'close'], expected: 'write', note: 'discards whatever was on that tab' },
  { argv: ['tab'], expected: 'write', note: 'bare form is ambiguous, so it takes the strict path' },
  { argv: ['scrollintoview', '@e5'], expected: 'read' },

  // ── unclassified: refused ──
  { argv: [], expected: 'unclassified' },
  { argv: ['eval', 'document.title'], expected: 'unclassified', note: 'arbitrary JS cannot be classified' },
  { argv: ['chat', 'do the thing'], expected: 'unclassified' },
  { argv: ['--session'], expected: 'unclassified', note: 'global flags belong to the runtime' },
  { argv: ['--json', 'get', 'title'], expected: 'unclassified' },
  { argv: ['some-new-upstream-verb'], expected: 'unclassified', note: 'the fail-closed default' },
];

/** Rows whose actual classification differs from the expectation. */
export function failingSamples(): Array<{ sample: VerbSample; actual: VerbClass }> {
  return VERB_SAMPLES.flatMap((sample) => {
    const actual = classify(sample.argv);
    return actual === sample.expected ? [] : [{ sample, actual }];
  });
}

function check(): void {
  const failures = failingSamples();
  for (const { sample, actual } of failures) {
    console.error(
      `FAIL  ${JSON.stringify(sample.argv)}\n` +
        `      expected: ${sample.expected}\n` +
        `      got:      ${actual}`,
    );
  }

  console.log(`\n${VERB_SAMPLES.length - failures.length} passed, ${failures.length} failed`);
  process.exitCode = failures.length === 0 ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  check();
}
