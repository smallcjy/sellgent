#!/usr/bin/env tsx
/**
 * One real write through the real gate, on the page that used to break it.
 *
 * `verify-scrolling-columns.ts` checks the label. This checks the consequence:
 * the gate refusing a write whose column it misread. That refusal is what cost
 * 275s of the recorded `ae-sku` run — 42 writes turned away, 25 of which then
 * went through unchanged after nothing but a fresh snapshot.
 *
 * The sequence is the one that failed, in order:
 *
 *   1. snapshot          — the model looks; the witness records role+name+column
 *   2. write a far cell  — Playwright scrolls it into view, so the body
 *                          container and the header container part company
 *   3. write another     — the gate re-measures, and this is where it used to
 *                          decide the target had become a different element
 *
 * Two things have to hold at step 3: the write is not refused, and the column
 * the credential binds is the cell's actual column. Passing by losing the column
 * would be the wrong kind of green — it is the dimension that keeps a price out
 * of the wrong country's cell — so the bound target is checked, not just the
 * outcome.
 *
 * Run: npx tsx fixtures/verify-scrolling-write.ts
 */

import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Channel } from '../src/harness/channel/channel.js';
import { Perception } from '../src/harness/perception/perception.js';
import { Gate } from '../src/harness/gate/gate.js';
import { resolveBrowserBinary } from '../src/harness/channel/binary.js';

/** Left-to-right, as `fixtures/pages/scrolling-columns.html` lays it out. */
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

let failures = 0;

function check(name: string, pass: boolean, detail?: string): void {
  console.log(`${pass ? '✓' : '✗'} ${name}`);
  if (!pass) {
    failures++;
    if (detail) console.log(`  ${detail}`);
  }
}

function cellRefsInOrder(snapshot: string): string[] {
  const out: string[] = [];
  for (const line of snapshot.split('\n')) {
    if (!/^\s*-\s*textbox\b/.test(line)) continue;
    const m = /\[(?:[^\]]*\s)?ref=(e\d+)\b/.exec(line);
    if (m) out.push(m[1]!);
  }
  return out;
}

async function main(): Promise<void> {
  const page = pathToFileURL(join(process.cwd(), 'fixtures/pages/scrolling-columns.html')).href;
  const channel = new Channel({
    binaryPath: resolveBrowserBinary().path,
    sessionName: `sellgent-verify-${randomUUID().slice(0, 8)}`,
    timeoutMs: 30_000,
    maxOutput: 40_000,
  });
  const perception = new Perception(channel);

  // `accept-writes` so the run needs no human at the keyboard. The gate still
  // issues a credential, still binds the column, still re-checks freshness —
  // only the card is skipped, and the card is not what is under test.
  const gate = new Gate({
    channel,
    perception,
    ask: async () => 'y',
    permissionLevel: 'accept-writes',
  });

  try {
    const opened = await channel.read(['open', page]);
    if (opened.kind === 'refused') throw new Error(`could not open the fixture: ${opened.message}`);

    // Step 1. The model looks, and the gate records what it saw.
    const snap = await channel.read(['snapshot', '-i']);
    if (snap.kind === 'refused') throw new Error('could not snapshot');
    const refs = cellRefsInOrder(snap.result.stdout);
    check(`fixture exposes ${COLUMNS.length} cells`, refs.length === COLUMNS.length, `saw ${refs.length}`);
    if (refs.length !== COLUMNS.length) return;
    await gate.witnessPage();

    // Step 2. A write to the far right, which drags the body container with it.
    const farIndex = refs.length - 1;
    const far = refs[farIndex]!;
    const first = await gate.requestWrite(['fill', `@${far}`, '19.90'], 'set the last column');
    check(
      `write to the far cell (@${far}) is allowed`,
      first.kind === 'ran',
      first.kind === 'refused' ? first.message.split('\n')[0] : undefined,
    );
    if (first.kind !== 'ran') return;
    check(
      `its credential binds "${COLUMNS[farIndex]}"`,
      first.audit?.columnVerified === true,
      `columnVerified=${first.audit?.columnVerified}`,
    );

    // Step 3. The write that used to be refused. Same witness, no re-snapshot —
    // exactly what the model does when it batches a row, and exactly the state
    // the gate misread.
    const nextIndex = farIndex - 1;
    const next = refs[nextIndex]!;
    const second = await gate.requestWrite(['fill', `@${next}`, '18.80'], 'set the next column');
    check(
      `the following write (@${next}) is not refused after the scroll`,
      second.kind === 'ran',
      second.kind === 'refused' ? second.message.split('\n')[0] : undefined,
    );
    if (second.kind !== 'ran') return;
    check(
      `its credential binds "${COLUMNS[nextIndex]}"`,
      second.audit?.columnVerified === true,
      `columnVerified=${second.audit?.columnVerified}`,
    );

    // The value has to have landed in the cell that was approved, which is the
    // failure the column dimension exists to catch: a write that exits 0 and
    // reads back fine because it wrote the wrong field.
    const readback = await perception.value(`@${next}`);
    check(`@${next} reads 18.80`, readback.text.includes('18.80'), `read "${readback.text}"`);
    const neighbour = await perception.value(`@${far}`);
    check(
      `@${far} still holds its own value, not the second write`,
      neighbour.text.includes('19.90'),
      `read "${neighbour.text}"`,
    );

    const batch = await gate.requestBatchWrite(
      [
        ['fill', `@${refs[0]}`, '11.10'],
        ['fill', `@${refs[1]}`, '12.20'],
      ],
      'set two fixture prices',
    );
    check(
      'batch executes both approved writes',
      batch.length === 2 && batch.every((outcome) => outcome.kind === 'ran'),
      `outcomes=${batch.map((outcome) => outcome.kind).join(',')}`,
    );
    check(
      'batch credentials retain per-column bindings',
      batch.every((outcome) => outcome.kind === 'ran' && outcome.audit?.columnVerified === true),
    );
    const firstBatchValue = await perception.value(`@${refs[0]}`);
    const secondBatchValue = await perception.value(`@${refs[1]}`);
    check(
      'batch readback matches both approved values',
      firstBatchValue.text.includes('11.10') && secondBatchValue.text.includes('12.20'),
      `read "${firstBatchValue.text}" and "${secondBatchValue.text}"`,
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
