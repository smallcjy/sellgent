#!/usr/bin/env tsx
/**
 * The violating trace for "a column label is read across a differential scroll".
 *
 * `resolveColumns` maps a cell to a column by asking which header's horizontal
 * span contains the cell's centre, and it reads both with `get box`, which
 * answers in *viewport* coordinates. That is sound only while headers and cells
 * share one scroll offset. On the page this was built for they do not: the
 * header row sits in a container that does not scroll and the body row in one
 * that does, so `fill` dragging an off-screen cell into view moves every cell
 * while every header stays put. Each cell then lands in some other column's
 * span, and the answer is confidently wrong rather than missing.
 *
 * Measured on the real run this reproduces (`logs/operations.jsonl`, the
 * `ae-sku` segment): 42 writes refused as stale refs, 30 with identical
 * role+name where only the column differed, 25 of which then succeeded on a
 * byte-identical retry after nothing but a fresh snapshot. Across snapshot
 * pairs, 49% of shared refs changed column when a write happened in between
 * versus 6% when none did.
 *
 * What this checks, in one line: **every cell that gets a label gets the right
 * one, whether or not the two containers are at the same offset.** A missing
 * label is a pass — that is the documented fail-open for unreadable geometry —
 * but the last check makes sure the labels do not all vanish, because the gate
 * compares this column and the audit asserts it as `columnVerified`.
 *
 * Run: npx tsx fixtures/verify-scrolling-columns.ts
 */

import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Channel } from '../src/harness/channel/channel.js';
import { Perception } from '../src/harness/perception/perception.js';
import { resolveColumns } from '../src/harness/perception/columnLabels.js';
import { resolveBrowserBinary } from '../src/harness/channel/binary.js';

/** Left-to-right column order as the fixture lays it out. */
const COLUMNS = [
  '俄罗斯 零售价(CNY)',
  '巴西 零售价(CNY)',
  '美国 零售价(CNY)',
  '韩国 零售价(CNY)',
  '沙特阿拉伯 零售价(CNY)',
  '以色列 零售价(CNY)',
  '墨西哥 零售价(CNY)',
  '智利 零售价(CNY)',
  '乌克兰 零售价(CNY)',
  '白俄罗斯 零售价(CNY)',
];

/** The contrast case: one scroll context, cells as `<td>` under a `<tr>`. */
const PLAIN_COLUMNS = ['Name', 'Price', 'Stock'];

let failures = 0;

function check(name: string, pass: boolean, detail?: string): void {
  console.log(`${pass ? '✓' : '✗'} ${name}`);
  if (!pass) {
    failures++;
    if (detail) console.log(`  ${detail}`);
  }
}

/**
 * Cell refs in document order, which for this fixture is column order.
 *
 * Read off the rendered snapshot rather than the JSON form because that is what
 * `resolveColumns` itself parses, so both sides agree about which lines count.
 */
function cellRefsInOrder(snapshot: string): string[] {
  const out: string[] = [];
  for (const line of snapshot.split('\n')) {
    if (!/^\s*-\s*textbox\b/.test(line)) continue;
    const m = /\[(?:[^\]]*\s)?ref=(e\d+)\b/.exec(line);
    if (m) out.push(m[1]!);
  }
  return out;
}

/**
 * Compare a label set against the truth the fixture's markup fixes.
 *
 * Labelled-and-wrong is the only failure. Unlabelled is allowed: the fix is
 * permitted to discard a whole pass it cannot trust, and saying nothing is the
 * documented answer for "we could not look".
 */
function report(stage: string, labels: Map<string, string>, refs: string[]): void {
  const wrong: string[] = [];
  let labelled = 0;

  refs.forEach((ref, i) => {
    const got = labels.get(ref);
    if (got === undefined) return;
    labelled++;
    const want = COLUMNS[i]!;
    if (got !== want) wrong.push(`@${ref} (col ${i + 1}): want "${want}", got "${got}"`);
  });

  console.log(`  ${stage}: ${labelled}/${refs.length} labelled, ${wrong.length} wrong`);
  for (const line of wrong.slice(0, 6)) console.log(`    ${line}`);

  check(`${stage}: no cell is labelled with the wrong column`, wrong.length === 0);
}

async function main(): Promise<void> {
  const page = pathToFileURL(join(process.cwd(), 'fixtures/pages/scrolling-columns.html')).href;
  const PLAIN_TABLE = pathToFileURL(join(process.cwd(), 'fixtures/pages/plain-table.html')).href;
  const binary = resolveBrowserBinary();
  const channel = new Channel({
    binaryPath: binary.path,
    sessionName: `sellgent-verify-${randomUUID().slice(0, 8)}`,
    timeoutMs: 30_000,
    maxOutput: 40_000,
  });
  const perception = new Perception(channel);

  try {
    const opened = await channel.read(['open', page]);
    if (opened.kind === 'refused') throw new Error(`could not open the fixture: ${opened.message}`);

    const first = await channel.read(['snapshot', '-i']);
    if (first.kind === 'refused') throw new Error(`could not snapshot: ${first.message}`);
    const refs = cellRefsInOrder(first.result.stdout);
    check(`fixture exposes ${COLUMNS.length} cells`, refs.length === COLUMNS.length, `saw ${refs.length}`);
    if (refs.length !== COLUMNS.length) return;

    // Baseline: nothing has scrolled, so both passes see the same offset. This
    // has always worked, and it is here so a regression cannot hide behind the
    // interesting case below.
    console.log('\n— unscrolled page —');
    const before = await resolveColumns(first.result.stdout, perception);
    report('at rest', new Map(before.map((c) => [c.ref, c.column])), refs);

    // The real sequence: a write to a cell off to the right drags the body
    // container with it while the header container stays where it was. From here
    // on the two are at different offsets, which is the whole failure.
    //
    // `fill` needs a credential, and issuing one here would mean standing up the
    // gate. `scrollintoview` moves the page exactly the way a fill's own
    // auto-scroll does, which is the condition under test.
    console.log('\n— after a write scrolls the body but not the headers —');
    const target = refs[refs.length - 1]!;
    const scrolled = await channel.read(['scrollintoview', `@${target}`]);
    if (scrolled.kind === 'refused') throw new Error(`could not scroll: ${scrolled.message}`);

    // Deliberately reusing the *first* snapshot's text: that is what the gate
    // does on a re-check, and it is the state the model's refs came from.
    const after = await resolveColumns(first.result.stdout, perception);
    report('after scroll', new Map(after.map((c) => [c.ref, c.column])), refs);

    // The other half of the guarantee. Refusing to label anything would satisfy
    // "nothing is wrong" while making the column dimension useless — the audit's
    // `columnVerified` would quietly go to zero and the gate would lose the
    // dimension that stops a price landing in the wrong country's cell.
    //
    // The body is still scrolled here, on purpose: this is the state the model
    // actually works in for most of a long row, so labelling has to keep working
    // in it rather than only on a freshly loaded page.
    console.log('\n— labels have to survive a scrolled body, not just vanish —');
    const settled = await channel.read(['snapshot', '-i']);
    if (settled.kind === 'refused') throw new Error('could not re-snapshot');
    const settledRefs = cellRefsInOrder(settled.result.stdout);
    const resettled = await resolveColumns(settled.result.stdout, perception);
    const map = new Map(resettled.map((c) => [c.ref, c.column]));
    report('re-snapshot', map, settledRefs);

    // Most, not all: a cell scrolled clear of every header span has no honest
    // answer, and declining that one is correct. Losing the majority is not.
    const labelled = settledRefs.filter((r) => map.has(r)).length;
    check(
      `re-snapshot still labels most cells (${labelled}/${settledRefs.length})`,
      labelled > settledRefs.length / 2,
      'labelling collapsed on a page that reads fine',
    );

    // An ordinary `<table>` is the other shape this has to keep working on, and
    // it very nearly broke: there the nearest ref-carrying ancestor of a cell is
    // its own `<td>`, so measuring against it put every cell at offset zero and
    // labelled a whole row with column 1. Cheap to check, and it is exactly the
    // regression that would otherwise ship silently.
    console.log('\n— an ordinary table, one scroll context —');
    const plain = await channel.read(['open', PLAIN_TABLE]);
    if (plain.kind === 'refused') throw new Error(`could not open the plain table: ${plain.message}`);
    const plainSnap = await channel.read(['snapshot', '-i']);
    if (plainSnap.kind === 'refused') throw new Error('could not snapshot the plain table');
    const plainRefs = cellRefsInOrder(plainSnap.result.stdout);
    const plainCols = await resolveColumns(plainSnap.result.stdout, perception);
    const plainMap = new Map(plainCols.map((c) => [c.ref, c.column]));
    const plainWrong = plainRefs.filter((r, i) => {
      const got = plainMap.get(r);
      return got !== undefined && got !== PLAIN_COLUMNS[i % PLAIN_COLUMNS.length];
    });
    console.log(
      `  plain table: ${plainRefs.filter((r) => plainMap.has(r)).length}/${plainRefs.length} labelled, ${plainWrong.length} wrong`,
    );
    check('plain table: every label is right', plainWrong.length === 0);
    check(
      'plain table: labels are still produced',
      plainRefs.every((r) => plainMap.has(r)),
      'a table needing no origin correction lost its labels',
    );
  } finally {
    await channel.close();
  }

  console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) failed.`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
