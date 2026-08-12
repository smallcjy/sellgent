/**
 * Storage-layer checks for route memory (change B of stage 3).
 *
 * These cover the branches change B added to JsonlMemoryStore, each of which
 * fails silently if wrong:
 *   - a route must never come back from `recall` (that would inject a route hint
 *     with no landmark check behind it)
 *   - routes fold on goal, not text
 *   - routes never promote to site_knowledge
 *   - a route without usable landmarks is dropped on read
 *
 * Run: npx tsx fixtures/check-route-store.ts   (exit 0 = all passed)
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonlMemoryStore } from '../src/harness/memory/storage/jsonlMemoryStore.js';

const ORIGIN = 'https://shop.example.com';
const ACCOUNT_A = '/profiles/a';
const ACCOUNT_B = '/profiles/b';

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

async function main(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'sellgent-route-'));
  const file = join(dir, 'memories.jsonl');
  const store = new JsonlMemoryStore(file);

  try {
    // --- a route is stored, and stays out of recall ------------------------
    await store.remember({
      kind: 'route',
      origin: ORIGIN,
      account: ACCOUNT_A,
      text: 'Products then New product; price is on the Pricing tab.',
      route: {
        goal: 'list a new product',
        path: 'Products then New product; price is on the Pricing tab.',
        landmarks: [
          { role: 'heading', name: 'New product' },
          { role: 'tab', name: 'Pricing' },
        ],
        capturedAt: `${ORIGIN}/products/new`,
      },
    });

    await store.remember({
      kind: 'working_strategy',
      origin: ORIGIN,
      account: ACCOUNT_A,
      text: 'Always save as draft first.',
    });

    check('all() sees both', (await store.all()).length, 2);
    check(
      'recall excludes routes',
      (await store.recall(ORIGIN, ACCOUNT_A)).map((e) => e.kind),
      ['working_strategy'],
    );
    check(
      'routes() returns the route',
      (await store.routes(ORIGIN, ACCOUNT_A)).map((e) => e.route?.goal),
      ['list a new product'],
    );
    check('routes() is account-scoped', (await store.routes(ORIGIN, ACCOUNT_B)).length, 0);
    check('routes() needs an account', (await store.routes(ORIGIN, undefined)).length, 0);

    // --- re-teaching the same goal replaces, not duplicates ----------------
    await store.remember({
      kind: 'route',
      origin: ORIGIN,
      account: ACCOUNT_A,
      text: 'Products then New product; price moved to the Details tab.',
      route: {
        goal: 'list a new product',
        path: 'Products then New product; price moved to the Details tab.',
        landmarks: [{ role: 'heading', name: 'New product' }],
        capturedAt: `${ORIGIN}/products/new`,
      },
    });

    const afterRelearn = await store.routes(ORIGIN, ACCOUNT_A);
    check('same goal folds into one entry', afterRelearn.length, 1);
    check('the newer landmarks win', afterRelearn[0]?.route?.landmarks.length, 1);
    check('timesSeen counts the re-teach', afterRelearn[0]?.timesSeen, 2);

    // --- a different goal is a different route, same steps or not ----------
    await store.remember({
      kind: 'route',
      origin: ORIGIN,
      account: ACCOUNT_A,
      text: 'Products then New product; price moved to the Details tab.',
      route: {
        goal: 'issue a refund',
        path: 'Products then New product; price moved to the Details tab.',
        landmarks: [{ role: 'heading', name: 'Refunds' }],
        capturedAt: `${ORIGIN}/refunds`,
      },
    });
    check('identical text under a different goal is a second route', (await store.routes(ORIGIN, ACCOUNT_A)).length, 2);

    // --- routes never promote across accounts ------------------------------
    await store.remember({
      kind: 'route',
      origin: ORIGIN,
      account: ACCOUNT_B,
      text: 'Products then New product; price is on the Pricing tab.',
      route: {
        goal: 'list a new product',
        path: 'Products then New product; price is on the Pricing tab.',
        landmarks: [{ role: 'heading', name: 'New product' }],
        capturedAt: `${ORIGIN}/products/new`,
      },
    });
    const promoted = (await store.all()).filter((e) => e.kind === 'site_knowledge');
    check('no route was promoted to site knowledge', promoted.length, 0);
    check('account B has its own route', (await store.routes(ORIGIN, ACCOUNT_B)).length, 1);
    check('account A keeps two', (await store.routes(ORIGIN, ACCOUNT_A)).length, 2);

    // --- malformed routes are dropped on read ------------------------------
    // Hand-edited or half-written lines. Each of these would otherwise be a
    // route that can never fail its landmark check.
    const bad = [
      { id: 'x1', kind: 'route', origin: ORIGIN, text: 'no route field', learnedAt: '2026-01-01T00:00:00.000Z', timesSeen: 1 },
      { id: 'x2', kind: 'route', origin: ORIGIN, text: 'empty landmarks', learnedAt: '2026-01-01T00:00:00.000Z', timesSeen: 1, route: { goal: 'g', path: 'p', landmarks: [], capturedAt: ORIGIN } },
      { id: 'x3', kind: 'route', origin: ORIGIN, text: 'no goal', learnedAt: '2026-01-01T00:00:00.000Z', timesSeen: 1, route: { goal: '', path: 'p', landmarks: [{ role: 'heading', name: 'X' }], capturedAt: ORIGIN } },
      { id: 'x4', kind: 'route', origin: ORIGIN, text: 'nameless landmark', learnedAt: '2026-01-01T00:00:00.000Z', timesSeen: 1, route: { goal: 'g', path: 'p', landmarks: [{ role: 'heading', name: '' }], capturedAt: ORIGIN } },
    ];
    const badFile = join(dir, 'bad.jsonl');
    await writeFile(badFile, bad.map((b) => JSON.stringify(b)).join('\n') + '\n', 'utf8');
    check('every malformed route is dropped', (await new JsonlMemoryStore(badFile).all()).length, 0);

    // --- a good route survives alongside a bad one -------------------------
    const mixedFile = join(dir, 'mixed.jsonl');
    await writeFile(
      mixedFile,
      [
        JSON.stringify(bad[0]),
        JSON.stringify({ id: 'ok', kind: 'route', origin: ORIGIN, account: ACCOUNT_A, text: 'good', learnedAt: '2026-01-02T00:00:00.000Z', timesSeen: 1, route: { goal: 'g', path: 'p', landmarks: [{ role: 'heading', name: 'X' }], capturedAt: ORIGIN } }),
        'not json at all',
      ].join('\n') + '\n',
      'utf8',
    );
    check('a bad line never hides a good one', (await new JsonlMemoryStore(mixedFile).all()).map((e) => e.id), ['ok']);

    // --- forget still works on a route -------------------------------------
    const target = afterRelearn[0]!.id;
    check('forget removes the route', await store.forget(target), true);
    check('and it is gone', (await store.routes(ORIGIN, ACCOUNT_A)).some((e) => e.id === target), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exit(1);
});
