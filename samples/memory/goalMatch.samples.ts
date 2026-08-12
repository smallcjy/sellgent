/**
 * Table-driven samples for goal matching.
 *
 * Silent failure mode, which is why this file exists (CLAUDE.md's explicit
 * exception, same class as verbs.samples.ts and landmark.samples.ts):
 *
 *   - matched when it should not have → the model gets a route to somewhere it
 *     was not going. It has landmarks, so it may even pass the gate, and then
 *     the hint is a confident wrong map. Expensive.
 *   - missed when it should have matched → no hint, the agent explores as it
 *     always did. Cheap.
 *
 * The threshold is set where it produces the second kind. These samples pin
 * that down: anything moving MIN_SCORE far enough to matter turns one red.
 *
 * Run: npx tsx samples/memory/goalMatch.samples.ts   (silent + exit 0 = all passed)
 */

import { bestRoute, goalScore, tokenize } from '../../src/harness/memory/retrieval/goalMatch.js';
import type { MemoryEntry } from '../../src/harness/memory/storage/memoryStore.js';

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

/** True when the request should retrieve this goal. */
function matches(request: string, goal: string): boolean {
  return goalScore(request, goal) >= 0.4;
}

// --------------------------------------------------------------- tokenize ----

check('drops stopwords', tokenize('set the price of a product'), ['set', 'price', 'product']);
check('lowercases', tokenize('Save Draft'), ['save', 'draft']);
check('keeps digits', tokenize('order 12345'), ['order', '12345']);
check('drops stray single letters', tokenize('a b price'), ['price']);
check('splits CJK per character', tokenize('上新品'), ['上', '新', '品']);
check('drops CJK stopwords', tokenize('帮我上新品'), ['上', '新', '品']);
check('mixed scripts', tokenize('修改 price 字段'), ['修', '改', 'price', '字', '段']);
check('empty in, empty out', tokenize(''), []);
check('punctuation only', tokenize('!!! ??? ...'), []);

// ------------------------------------------------------------------ score ----

check('identical goal scores 1', goalScore('save as draft', 'save as draft'), 1);
check('empty goal scores 0', goalScore('anything', ''), 0);
check('empty request scores 0', goalScore('', 'save as draft'), 0);

// Scored over the goal's tokens, not the request's: the request carries this
// run's values and the goal deliberately does not.
check(
  'extra words in the request do not dilute the score',
  goalScore("change a product's retail price to 5499 right now please", 'change retail price'),
  1,
);

// ---------------------------------------------------------------- matching ---

const PRICE_GOAL = "change a product's retail price and save as draft";
const REFUND_GOAL = 'issue a refund for an order';
const STOCK_GOAL = 'adjust the stock quantity of a product';

// Should match: the same request phrased as a later session would phrase it.
check('same words, different order', matches('save the retail price as a draft', PRICE_GOAL), true);
check('with this run’s values', matches('change the retail price to 4999', PRICE_GOAL), true);
check('imperative phrasing', matches('update retail price and save draft', PRICE_GOAL), true);

// Should not match: a different goal on the same site. This is the direction
// that costs something when it goes wrong.
check('a different goal on the same site', matches('issue a refund', PRICE_GOAL), false);
check('unrelated request', matches('what is on this page', PRICE_GOAL), false);
check('one shared word is not enough', matches('show me the product list', PRICE_GOAL), false);
check('shared word with the stock goal', matches('adjust stock', PRICE_GOAL), false);

// ------------------------------------------------------------- bestRoute -----

function route(goal: string, learnedAt: string): MemoryEntry {
  return {
    id: goal,
    kind: 'route',
    origin: 'https://shop.example.com',
    account: '/p/a',
    text: goal,
    learnedAt,
    timesSeen: 1,
    successCount: 0,
    failureCount: 0,
    route: { goal, path: 'p', landmarks: [{ role: 'heading', name: 'X' }], capturedAt: 'https://shop.example.com/x' },
  };
}

const CANDIDATES = [
  route(PRICE_GOAL, '2026-07-03T00:00:00.000Z'),
  route(REFUND_GOAL, '2026-07-02T00:00:00.000Z'),
  route(STOCK_GOAL, '2026-07-01T00:00:00.000Z'),
];

check(
  'picks the right route out of three',
  bestRoute('change the retail price and save as draft', CANDIDATES)?.entry.route?.goal,
  PRICE_GOAL,
);
check(
  'picks the refund route for a refund',
  bestRoute('issue a refund for order 8812', CANDIDATES)?.entry.route?.goal,
  REFUND_GOAL,
);
check(
  'returns nothing when none is close',
  bestRoute('export the monthly sales report', CANDIDATES),
  undefined,
);
check('empty candidate list', bestRoute('anything', []), undefined);
check(
  'entries without a route field are skipped',
  bestRoute('change the retail price and save as draft', [
    { ...CANDIDATES[0]!, route: undefined },
  ]),
  undefined,
);

// One route or none — never a ranked spread. Four wrong maps is the failure
// this returns-one shape exists to avoid.
check(
  'returns a single entry, not a list',
  typeof bestRoute('change the retail price and save as draft', CANDIDATES)?.entry.id,
  'string',
);

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
