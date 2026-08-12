/**
 * Table-driven samples for landmark parsing, matching, and selection.
 *
 * Silent failure mode, which is why this file exists at all (CLAUDE.md's
 * explicit exception to "zero new files", same class as verbs.samples.ts):
 *
 *   - a landmark that should have failed but resolved  → stale route injected,
 *     model clicks confidently on a page that moved. Expensive.
 *   - a landmark that should have resolved but failed   → hint dropped, model
 *     explores as it always did. Cheap.
 *
 * Neither shows up as an error at runtime. Both show up here.
 *
 * Run: npx tsx samples/memory/landmark.samples.ts   (silent + exit 0 = all passed)
 */

import {
  parseLandmarks,
  resolves,
  pickLandmarks,
  checkLandmarks,
  type Landmark,
} from '../../src/harness/memory/retrieval/landmark.js';

/** A snapshot in the shape agent-browser emits (see perception.ts:220). */
const PRODUCT_PAGE = `
- heading "Edit product" [ref=e1]
- textbox "Product title" [ref=e2]: Wireless Mouse X200
- textbox "Price" [ref=e3]: 5999
- button "Save draft" [ref=e4]
- button "Publish now" [ref=e5]
- link "Home link" [ref=e6]
- textbox "Search field" [ref=e7]
- link "Sign In" [ref=e8]
- generic "layout-wrapper" [ref=e9]
`;

/** Same site, different page. Shares only the chrome. */
const ORDERS_PAGE = `
- heading "Orders" [ref=e1]
- link "Home link" [ref=e2]
- textbox "Search field" [ref=e3]
- link "Sign In" [ref=e4]
- button "Export" [ref=e5]
`;

let passed = 0;
let failed = 0;

function check(label: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    passed++;
    return;
  }
  console.error(`FAIL  ${label}\n      expected: ${e}\n      got:      ${a}`);
  failed++;
}

// ---------------------------------------------------------------- parsing ----

check('parses role and name', parseLandmarks('- button "Save draft" [ref=e4]'), [
  { role: 'button', name: 'Save draft' },
]);

check(
  'value after the ref is not part of the name',
  parseLandmarks('- textbox "Price" [ref=e3]: 5999'),
  [{ role: 'textbox', name: 'Price' }],
);

check(
  'ref is never carried into the landmark',
  parseLandmarks('- button "Save" [ref=e99]').map((l) => Object.keys(l).sort()),
  [['name', 'role']],
);

check('escaped quote inside a name', parseLandmarks('- button "Say \\"hi\\"" [ref=e1]'), [
  { role: 'button', name: 'Say "hi"' },
]);

check('unnamed element is skipped', parseLandmarks('- generic [ref=e1]'), []);
check('empty name is skipped', parseLandmarks('- button "" [ref=e1]'), []);
check('blank snapshot yields nothing', parseLandmarks(''), []);
check('prose line yields nothing', parseLandmarks('Page loaded successfully.'), []);
check('leading dash is optional', parseLandmarks('heading "Orders" [ref=e1]'), [
  { role: 'heading', name: 'Orders' },
]);
check('indentation is ignored', parseLandmarks('    - tab "Pricing" [ref=e7]'), [
  { role: 'tab', name: 'Pricing' },
]);

// --------------------------------------------------------------- matching ----

const save: Landmark = { role: 'button', name: 'Save draft' };

check('resolves on the page it came from', resolves(PRODUCT_PAGE, save), true);
check('does not resolve on another page', resolves(ORDERS_PAGE, save), false);

check(
  'name match ignores case',
  resolves(PRODUCT_PAGE, { role: 'button', name: 'SAVE DRAFT' }),
  true,
);

// The two that keep a false positive out. Loosening either is the edit that
// turns a dropped hint into a confident wrong click.
check(
  'role must match exactly',
  resolves(PRODUCT_PAGE, { role: 'link', name: 'Save draft' }),
  false,
);
check(
  'name is not matched as a substring',
  resolves(PRODUCT_PAGE, { role: 'button', name: 'Save' }),
  false,
);
check(
  'name is not matched as a superstring',
  resolves(PRODUCT_PAGE, { role: 'button', name: 'Save draft now' }),
  false,
);

// ---------------------------------------------------------------- picking ----

check(
  'subtracts site chrome, keeps page identity',
  pickLandmarks(PRODUCT_PAGE, [ORDERS_PAGE], 3),
  [
    { role: 'heading', name: 'Edit product' },
    { role: 'textbox', name: 'Product title' },
    { role: 'textbox', name: 'Price' },
  ],
);

check(
  'session-state names are never picked',
  pickLandmarks('- link "Sign In" [ref=e1]\n- link "Register" [ref=e2]', [], 3),
  [],
);

check(
  'non-anchor roles are never picked',
  pickLandmarks('- generic "wrapper" [ref=e1]\n- list "items" [ref=e2]', [], 3),
  [],
);

check(
  'limit is respected',
  pickLandmarks(PRODUCT_PAGE, [ORDERS_PAGE], 1),
  [{ role: 'heading', name: 'Edit product' }],
);

check(
  'duplicates collapse to one',
  pickLandmarks('- button "Save" [ref=e1]\n- button "save" [ref=e2]', [], 3),
  [{ role: 'button', name: 'Save' }],
);

check(
  'no other pages means selectivity was never proven, so chrome survives',
  pickLandmarks('- link "Home link" [ref=e1]', [], 3),
  [{ role: 'link', name: 'Home link' }],
);

// ---------------------------------------------------------------- checking ---

const good: Landmark[] = [
  { role: 'heading', name: 'Edit product' },
  { role: 'button', name: 'Save draft' },
];

check('all resolve, so the route may be injected', checkLandmarks(PRODUCT_PAGE, good), true);

check(
  'one missing is enough to drop the whole route',
  checkLandmarks(PRODUCT_PAGE, [...good, { role: 'button', name: 'Archive' }]),
  false,
);

check('none resolve on a different page', checkLandmarks(ORDERS_PAGE, good), false);

// A route with nothing to check has no expiry check at all — the one thing this
// module exists to prevent. So it fails rather than passing vacuously.
check('empty landmark list fails', checkLandmarks(PRODUCT_PAGE, []), false);

check('empty snapshot fails', checkLandmarks('', good), false);

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
