/**
 * Table-driven samples for the ref-freshness invariant:
 * **a write executes only if its target still is what the model saw.**
 *
 * Third file in the class CLAUDE.md keeps after unit tests retire, and it earns
 * the slot the same way as the others: the failure is silent. A stale ref that
 * *fails* is loud and already classified `location`. A stale ref that resolves
 * to a different element writes into the wrong field, exits 0, and reads back
 * the value it just wrote — so the judge sees success. Nothing downstream can
 * catch it.
 *
 * The asymmetry:
 *   - refuses when it should not  → an extra snapshot. One wasted round.
 *   - allows when it should not   → wrong element edited, silently, and every
 *                                   later step builds on it. Expensive.
 *
 * The BEFORE/AFTER maps below are the real renumbering, captured from
 * agent-browser 0.33.0 against `fixtures/pages/stale-refs.html`: selecting a
 * colour inserts a button and a second form row, and three refs land on
 * different elements than they named a moment earlier.
 *
 * Run: npx tsx samples/gate/refFreshness.samples.ts
 */

import { RefWitness, checkRefFreshness } from '../../src/harness/gate/refFreshness.js';
import type { Perception, RefIdentity } from '../../src/harness/perception/perception.js';

/** Verbatim, before selecting a colour. */
const BEFORE: Record<string, RefIdentity> = {
  e1: { role: 'heading', name: 'Stale refs' },
  e2: { role: 'combobox', name: '' },
  e3: { role: 'textbox', name: '自定义名称' },
  e4: { role: 'option', name: '选择主色系' },
  e5: { role: 'option', name: '黄蓝' },
  e6: { role: 'option', name: '白色' },
};

/** Verbatim, after. Note e4/e5/e6 — same refs, different elements. */
const AFTER: Record<string, RefIdentity> = {
  e1: { role: 'heading', name: 'Stale refs' },
  e2: { role: 'combobox', name: '' },
  e3: { role: 'textbox', name: '自定义名称' },
  e4: { role: 'button', name: '图片上传' }, //  was option "选择主色系"
  e5: { role: 'combobox', name: '' }, //        was option "黄蓝"
  e6: { role: 'textbox', name: '自定义名称' }, // was option "白色"
  e7: { role: 'option', name: '选择主色系' },
  e8: { role: 'option', name: '黄蓝' },
  e9: { role: 'option', name: '白色' },
};

/**
 * A Perception stub.
 *
 * Both readers are here because `checkRefFreshness` picks between them: it calls
 * `refMapWithColumns` when the remembered identity carries a column and
 * `refMap` when it does not. Stubbing only the second left every column row
 * below reading `undefined` from a method that does not exist, which is a pass
 * for the wrong reason — the identities compare equal because neither side has
 * a column, not because the check works.
 */
function pageShowing(refs: Record<string, RefIdentity>): Perception {
  const map = () => new Map(Object.entries(refs));
  return {
    refMap: async () => map(),
    refMapWithColumns: async () => map(),
  } as unknown as Perception;
}

/** A page that cannot be read at all. */
const unreadable = pageShowing({});

function witnessOf(refs: Record<string, RefIdentity>): RefWitness {
  const w = new RefWitness();
  w.record(new Map(Object.entries(refs)));
  return w;
}

let passed = 0;
let failed = 0;

async function check(
  label: string,
  command: string[],
  witness: RefWitness,
  perception: Perception,
  expectFresh: boolean,
): Promise<void> {
  const result = await checkRefFreshness(command, witness, perception);
  if (result.fresh === expectFresh) {
    passed++;
    return;
  }
  console.error(
    `FAIL  ${label}\n      expected fresh=${expectFresh}, got fresh=${result.fresh}` +
      (result.fresh ? '' : `\n      reason: ${result.reason}`),
  );
  failed++;
}

// ── The bug, exactly as observed ──────────────────────────────────────────
// The model snapshots, selects a colour, then writes using a pre-mutation ref.

await check(
  'ref recycled from option to combobox — the wrong write',
  ['fill', '@e5', '1602A1'],
  witnessOf(BEFORE),
  pageShowing(AFTER),
  false,
);

await check(
  'ref recycled from option to textbox — resolves, still wrong element',
  ['fill', '@e6', '16602A2'],
  witnessOf(BEFORE),
  pageShowing(AFTER),
  false,
);

// The same recycling via `click` is deliberately NOT refused — see the
// regression rows below for why clicking is left alone.
await check(
  'ref recycled from option to button, reached by fill',
  ['fill', '@e4', 'x'],
  witnessOf(BEFORE),
  pageShowing(AFTER),
  false,
);

// ── Untouched elements must still go through ──────────────────────────────
// A page that mutated elsewhere is not a reason to refuse every write on it.
// Get this wrong and the check refuses constantly, then gets switched off.

await check(
  'the field that did not move is still writable after the mutation',
  ['fill', '@e3', '1602A1'],
  witnessOf(BEFORE),
  pageShowing(AFTER),
  true,
);

await check(
  'the combobox that did not move is still selectable',
  ['select', '@e2', '白色'],
  witnessOf(BEFORE),
  pageShowing(AFTER),
  true,
);

await check(
  'nothing changed at all',
  ['fill', '@e3', 'x'],
  witnessOf(BEFORE),
  pageShowing(BEFORE),
  true,
);

// ── A value is not an identity ────────────────────────────────────────────
// Filling a field changes what it reads. Refusing on that would refuse every
// second write to the same input.

await check(
  'same element holding a new value is still the same element',
  ['fill', '@e3', 'second write'],
  witnessOf(BEFORE),
  pageShowing({ ...AFTER, e3: { role: 'textbox', name: '自定义名称' } }),
  true,
);

// ── Never refuse on the absence of evidence ───────────────────────────────

await check(
  'unreadable page is not evidence the target moved',
  ['fill', '@e5', 'x'],
  witnessOf(BEFORE),
  unreadable,
  true,
);

await check(
  'ref never seen in a snapshot has no "before" to compare',
  ['fill', '@e99', 'x'],
  witnessOf(BEFORE),
  pageShowing(AFTER),
  true,
);

await check(
  'no snapshot recorded yet',
  ['fill', '@e5', 'x'],
  new RefWitness(),
  pageShowing(AFTER),
  true,
);

// Mismatch is symmetric: it does not matter which way the page moved.
await check(
  'reverse direction — textbox seen, option now present',
  ['fill', '@e6', 'x'],
  witnessOf(AFTER),
  pageShowing(BEFORE),
  false,
);

await check(
  'target absent from the current page passes through to the browser',
  ['fill', '@e9', 'x'],
  witnessOf(AFTER),
  pageShowing(BEFORE), // BEFORE has no e9 at all
  true,
);

// ── Regressions from the first version, both observed on the real page ────
//
// 1. `click` was gated. Clicking is how a page is explored — opening the
//    colour dropdown churns refs — so gating it refused hardest during normal
//    operation and made the dropdown unreachable. A misdirected click is also
//    not the silent failure this exists for: the page visibly does the wrong
//    thing and the next snapshot shows it.

await check(
  'click is not gated, even on a ref that moved',
  ['click', '@e5'],
  witnessOf(BEFORE),
  pageShowing(AFTER),
  true,
);

await check(
  'hover and other reads are untouched',
  ['hover', '@e5'],
  witnessOf(BEFORE),
  pageShowing(AFTER),
  true,
);

await check(
  'press has no ref target at all',
  ['press', 'Enter'],
  witnessOf(BEFORE),
  pageShowing(AFTER),
  true,
);

// The verbs that ARE gated — the silent ones.
await check(
  'select is gated',
  ['select', '@e5', '黄蓝'],
  witnessOf(BEFORE),
  pageShowing(AFTER),
  false,
);

await check(
  'clear is gated',
  ['clear', '@e6'],
  witnessOf(BEFORE),
  pageShowing(AFTER),
  false,
);

// 2. Anonymous layout wrappers. Measured on the real page: 6 of 15 refs were
//    `generic ""`. A mismatch between two of those is not evidence, and the
//    model cannot act on the refusal either.

const ANON_BEFORE = { e7: { role: 'generic', name: '' } };
const ANON_AFTER = { e7: { role: 'generic', name: '' } };

await check(
  'two anonymous generics are not judged',
  ['fill', '@e7', 'x'],
  witnessOf({ ...BEFORE, ...ANON_BEFORE }),
  pageShowing({ ...AFTER, e7: { role: 'group', name: '' } }),
  true,
);

await check(
  'unnamed but meaningfully-roled elements are still judged',
  ['fill', '@e2', 'x'],
  witnessOf(BEFORE), // e2 = combobox ""
  pageShowing({ ...AFTER, e2: { role: 'textbox', name: '' } }),
  false,
);

await check(
  'a named element that becomes anonymous is not judged',
  ['fill', '@e3', 'x'],
  witnessOf(BEFORE), // e3 = textbox "自定义名称"
  pageShowing({ ...AFTER, e3: { role: 'generic', name: '' } }),
  true,
);

void ANON_AFTER;

// ── The column dimension ──────────────────────────────────────────────────
//
// `role + name` cannot tell two cells of a price table apart: all 21 answer
// `textbox "请输入"`. The column is the third dimension that can, and it is what
// stopped `61.26` + `6556` = `61.266556` — a price written into the wrong
// country's cell, gate satisfied, exit 0.
//
// It is also the dimension that misfired. On one recorded run, 30 of 42 refused
// writes had identical role+name and differed only in column, and 25 of those
// then succeeded on a byte-identical retry — the labels had been read across a
// differential scroll (headers in a container that does not move, body in one
// that does). That is fixed in `columnLabels.ts` by measuring both sides against
// their own origin; these rows pin the comparison itself, which did not change.

const CELL = { role: 'textbox', name: '请输入' };

await check(
  'same name, different column — the wrong-country write',
  ['fill', '@e20', '61.26'],
  witnessOf({ e20: { ...CELL, column: '俄罗斯 零售价(CNY)' } }),
  pageShowing({ e20: { ...CELL, column: '美国 零售价(CNY)' } }),
  false,
);

await check(
  'same name, same column — the cell did not move',
  ['fill', '@e20', '61.26'],
  witnessOf({ e20: { ...CELL, column: '俄罗斯 零售价(CNY)' } }),
  pageShowing({ e20: { ...CELL, column: '俄罗斯 零售价(CNY)' } }),
  true,
);

// Geometry is unreadable on plenty of real pages, and "we could not measure" is
// not "the target moved". Both half-known cases stay open, matching the
// fail-open rule the rest of this file follows.
await check(
  'column known before, unreadable now — not evidence of a move',
  ['fill', '@e20', '61.26'],
  witnessOf({ e20: { ...CELL, column: '俄罗斯 零售价(CNY)' } }),
  pageShowing({ e20: CELL }),
  true,
);

await check(
  'column unknown before, known now — nothing to compare against',
  ['fill', '@e20', '61.26'],
  witnessOf({ e20: CELL }),
  pageShowing({ e20: { ...CELL, column: '美国 零售价(CNY)' } }),
  true,
);

// The column is an extra dimension, not a substitute: a role or name change is
// still a mismatch even when the column agrees.
await check(
  'matching column does not excuse a changed role',
  ['fill', '@e20', '61.26'],
  witnessOf({ e20: { ...CELL, column: '俄罗斯 零售价(CNY)' } }),
  pageShowing({ e20: { role: 'combobox', name: '请输入', column: '俄罗斯 零售价(CNY)' } }),
  false,
);

// ── Non-ref targets are not this check's business ─────────────────────────

await check(
  'a CSS selector is not a ref',
  ['fill', '#price', 'x'],
  witnessOf(BEFORE),
  pageShowing(AFTER),
  true,
);

await check(
  'a verb with no target',
  ['press', 'Enter'],
  witnessOf(BEFORE),
  pageShowing(AFTER),
  true,
);

// ── A fresh snapshot clears the record ────────────────────────────────────
// This is the recovery path the refusal tells the model to take. If re-reading
// did not clear it, the model would be stuck refusing forever.

const recovered = witnessOf(BEFORE);
recovered.record(new Map(Object.entries(AFTER)));
await check(
  're-snapshotting makes the new refs writable',
  ['fill', '@e6', '16602A2'],
  recovered,
  pageShowing(AFTER),
  true,
);

// An unreadable snapshot must not wipe what we knew — that would turn a failed
// probe into a blanket permit.
const notWiped = witnessOf(BEFORE);
notWiped.record(new Map());
await check(
  'an unreadable snapshot does not erase the record',
  ['fill', '@e5', 'x'],
  notWiped,
  pageShowing(AFTER),
  false,
);

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
