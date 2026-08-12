#!/usr/bin/env tsx
/**
 * Four rows of one dropdown, in the order the model does them.
 *
 * Reproduces the reported run: `browser_choose` succeeded on the first SKU and
 * failed on the next three, and the model fell back to click → snapshot → click.
 * Two mechanisms could produce that, and both make row 1 the only special case:
 *
 *   A. **A stale trigger ref.** Row 1's ref comes from a snapshot the model took
 *      on a settled page. Rows 2-4 come from the snapshot `requestChoose` hands
 *      back, taken while the popup layer may still be in the DOM. A body-level
 *      layer renumbers everything (measured on `modal-dropdown.html`: 18 of 19
 *      refs kept their number and changed element), so those refs can be off by
 *      a whole segment — and `click` is outside `refFreshness` by design, so
 *      nothing refuses them.
 *
 *   B. **The value recurring as an identity.** Once row 1 reads 是, the page
 *      holds a 是 that is not an option. The option resolution added in
 *      `requestChoose` scopes to identities *newly appeared* since the trigger
 *      click, so an option whose (role, name) key already existed is dropped —
 *      and this fixture's trigger renders its value in a child node, which can
 *      share both role and name with the option's own inner node.
 *
 * So this probe sources refs exactly as the model does rather than re-snapshotting
 * per row, because re-snapshotting is the thing that would hide A.
 *
 * Part 1 measures the tree, Part 2 tests B in isolation, Part 3 runs the sequence.
 *
 * Run: npx tsx fixtures/probe-select-dropdown.ts
 *      npx tsx fixtures/probe-select-dropdown.ts slow    # 300ms option paint
 */

import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Channel } from '../src/harness/channel/channel.js';
import { Perception, type RefIdentity } from '../src/harness/perception/perception.js';
import { Gate } from '../src/harness/gate/gate.js';
import { resolveBrowserBinary } from '../src/harness/channel/binary.js';

const SLOW = process.argv.includes('slow');
const PAGE =
  pathToFileURL(join(process.cwd(), 'fixtures/pages/select-dropdown.html')).href +
  (SLOW ? '?slow' : '');

const OPTION = '是';

/** The identity key the gate's diff uses: role and name, whitespace squashed. */
function key(id: RefIdentity): string {
  return `${id.role}|${id.name.replace(/\s+/g, '')}`;
}

function fmt(refs: Map<string, RefIdentity>): string {
  return [...refs]
    .sort((a, b) => Number(a[0].slice(1)) - Number(b[0].slice(1)))
    .map(([ref, id]) => `    @${ref}  ${id.role} "${id.name}"`)
    .join('\n');
}

/** Every ref whose name reads this, with its role — the ambiguity, counted. */
function byName(refs: Map<string, RefIdentity>, name: string): string[] {
  const want = name.replace(/\s+/g, '');
  return [...refs]
    .filter(([, id]) => id.name.replace(/\s+/g, '') === want)
    .map(([ref, id]) => `@${ref} (${id.role})`);
}

/**
 * The combobox refs in document order, as the model would read them off a
 * snapshot to address one row at a time.
 */
function triggerRefs(refs: Map<string, RefIdentity>): string[] {
  return [...refs]
    .filter(([, id]) => id.role === 'combobox')
    .sort((a, b) => Number(a[0].slice(1)) - Number(b[0].slice(1)))
    .map(([ref]) => ref);
}

/** `#status`, with the content-boundary markers stripped. */
async function status(channel: Channel): Promise<string> {
  const out = await channel.read(['get', 'text', '#status']);
  if (out.kind === 'refused') return '(unreadable)';
  return out.result.stdout
    .split('\n')
    .filter((l) => !l.startsWith('---'))
    .join('')
    .trim();
}

async function main(): Promise<void> {
  const channel = new Channel({
    binaryPath: resolveBrowserBinary().path,
    sessionName: `sellgent-probe-${randomUUID().slice(0, 8)}`,
    timeoutMs: 30_000,
    maxOutput: 60_000,
  });
  const perception = new Perception(channel);
  const gate = new Gate({
    channel,
    perception,
    ask: async () => 'y',
    permissionLevel: 'accept-writes',
  });

  try {
    const opened = await channel.read(['open', PAGE]);
    if (opened.kind === 'refused') throw new Error(`could not open: ${opened.message}`);
    console.log(`page: ${SLOW ? 'select-dropdown.html?slow' : 'select-dropdown.html'}\n`);

    // ------------------------------------------------------------------ Part 1
    console.log('=== 1. what the popup does to the tree ===\n');

    const closed = await perception.refMap();
    console.log(`refs with the popup closed (${closed.size}):`);
    console.log(fmt(closed));

    const triggers = triggerRefs(closed);
    console.log(`\ncombobox refs in order: ${triggers.map((r) => `@${r}`).join(', ')}`);
    if (triggers.length === 0) throw new Error('fixture exposed no combobox');

    // Open row 1's dropdown by hand, so the tree can be read with it open.
    await gate.witnessPage();
    const click = await gate.requestWrite(['click', `@${triggers[0]}`], 'open row 1');
    console.log(`\nclick @${triggers[0]} → ${click.kind}`);
    if (SLOW) await new Promise((r) => setTimeout(r, 500));

    const expanded = await channel.probe(['get', 'attr', `@${triggers[0]}`, 'aria-expanded']);
    const expandedValue =
      expanded.kind === 'ran'
        ? (JSON.parse(expanded.result.stdout.slice(expanded.result.stdout.indexOf('{')))
            ?.data?.value ?? null)
        : '(unreadable)';
    console.log(`aria-expanded on the trigger = ${JSON.stringify(expandedValue)}`);

    const open = await perception.refMap();
    console.log(`\nrefs with the popup open (${open.size}):`);
    console.log(fmt(open));

    const tree = await channel.read(['snapshot', '-i']);
    if (tree.kind === 'ran') {
      console.log('\nthe tree, popup open:');
      console.log(
        tree.result.stdout
          .split('\n')
          .filter((l) => l.trim() && !l.startsWith('---'))
          .map((l) => `    ${l}`)
          .join('\n'),
      );
    }

    // Does the popup produce both an `option` and a bare text node? That is what
    // the real page reported, and it decides whether role alone separates the
    // option from a trigger showing the same value.
    console.log(`\n${OPTION} in the open popup: ${byName(open, OPTION).join(', ') || '(none)'}`);

    // Renumbering, stated as the diff a ref-id comparison would produce.
    const moved = [...open].filter(([ref, id]) => {
      const was = closed.get(ref);
      return was && key(was) !== key(id);
    });
    console.log(
      `refs that kept their number and changed element: ${moved.length} of ${closed.size}`,
    );
    for (const [ref, id] of moved.slice(0, 6)) {
      const was = closed.get(ref)!;
      console.log(`    @${ref}: ${was.role} "${was.name}" → ${id.role} "${id.name}"`);
    }

    // ------------------------------------------------------------------ Part 2
    // Mechanism B on its own: with row 1 already set to 是, is the option's
    // identity key *new* when row 2 opens? If it is not, the scoped resolution
    // added to `requestChoose` cannot see it.
    console.log('\n\n=== 2. is the option a new identity once a row holds it? ===\n');

    await channel.read(['reload']);
    const fresh = await perception.refMap();
    const rowRefs = triggerRefs(fresh);
    await gate.witnessPage();
    const first = await gate.requestChoose(
      { trigger: `@${rowRefs[0]}`, option: OPTION },
      'set row 1',
    );
    console.log(`row 1 via requestChoose → ${first.kind}`);
    console.log(`#status = ${JSON.stringify(await status(channel))}`);

    if (first.kind === 'ran') {
      const settled = await perception.refMap();
      console.log(`\n${OPTION} page-wide, popup closed: ${byName(settled, OPTION).join(', ') || '(none)'}`);

      const beforeKeys = new Set([...settled.values()].map(key));
      const row2 = triggerRefs(settled)[1];
      if (row2) {
        await gate.witnessPage();
        await gate.requestWrite(['click', `@${row2}`], 'open row 2 by hand');
        if (SLOW) await new Promise((r) => setTimeout(r, 500));
        const withRow2 = await perception.refMap();

        const appeared = [...withRow2].filter(([, id]) => !beforeKeys.has(key(id)));
        console.log(
          `\nidentities new since row 2's click: ` +
            `${appeared.map(([r, id]) => `@${r} ${id.role} "${id.name}"`).join(', ') || '(none)'}`,
        );
        const optionIsNew = appeared.some(
          ([, id]) => id.name.replace(/\s+/g, '') === OPTION,
        );
        console.log(
          `  → ${
            optionIsNew
              ? `"${OPTION}" IS among the new identities; scoped resolution can find it.`
              : `"${OPTION}" is NOT a new identity — row 1's value already holds that key, ` +
                `so scoped resolution drops the option.`
          }`,
        );
        await channel.read(['press', 'Escape']).catch(() => {});
      }
    }

    // ------------------------------------------------------------------ Part 3
    // The reported sequence. Refs are sourced the way the model sources them:
    // row 1 from a snapshot of a settled page, rows 2-4 from whatever the
    // previous `requestChoose` handed back.
    console.log('\n\n=== 3. four rows, refs sourced as the model sources them ===\n');

    await channel.read(['reload']);
    let snapshotRefs = await perception.refMap();
    let sourceOfRefs = 'the model\'s own snapshot';

    for (let row = 1; row <= 4; row++) {
      const refs = triggerRefs(snapshotRefs);
      const ref = refs[row - 1];
      const identity = ref ? snapshotRefs.get(ref) : undefined;

      console.log(`row ${row}: @${ref ?? '(none)'} from ${sourceOfRefs}`);
      console.log(
        `  the ref currently addresses: ${
          identity ? `${identity.role} "${identity.name}"` : '(not in that snapshot)'
        }`,
      );
      if (!ref) {
        console.log('  → no ref available for this row; stopping.\n');
        break;
      }

      await gate.witnessPage();
      const outcome = await gate.requestChoose(
        { trigger: `@${ref}`, option: OPTION },
        `set row ${row} 是否原箱`,
      );

      if (outcome.kind === 'refused') {
        console.log(`  → refused (${outcome.reason})`);
        console.log(`     ${outcome.message.split('\n')[0]}`);
      } else {
        console.log(`  → ran: ${outcome.result.stdout.split('\n')[0]}`);
      }
      console.log(`  #status = ${JSON.stringify(await status(channel))}\n`);

      // Next row's refs come from where the model's would: the snapshot this
      // call returned, not a fresh look.
      snapshotRefs = await perception.refMap();
      sourceOfRefs = `the snapshot requestChoose returned for row ${row}`;
    }

    console.log(`final: ${JSON.stringify(await status(channel))}`);

    // ------------------------------------------------------------------ 4
    // What the *old* whole-page lookup would have answered, row by row.
    //
    // `resolveByName` before this change searched the entire `snapshot -i` for
    // an exact name match and required exactly one hit. This walks the same four
    // rows and counts what it would have found — which is the number that
    // decides whether row 2 onward could ever have worked.
    console.log('\n\n=== 4. what the old whole-page lookup would have found ===\n');

    await channel.read(['reload']);
    await new Promise((r) => setTimeout(r, 200));

    for (let row = 1; row <= 4; row++) {
      const refs = await perception.refMap();
      const combos = [...refs].filter(([, id]) => id.role === 'combobox').map(([ref]) => ref);
      const trigger = combos[row - 1];
      if (!trigger) {
        console.log(`row ${row}: no combobox found`);
        break;
      }

      await gate.witnessPage();
      await gate.requestWrite(['click', `@${trigger}`], `open row ${row}`);
      await new Promise((r) => setTimeout(r, SLOW ? 600 : 250));

      const open = await perception.refMap();
      const hits = [...open]
        .filter(([, id]) => id.name.replace(/\s+/g, '') === OPTION)
        .map(([ref, id]) => `@${ref} (${id.role})`);

      const verdict =
        hits.length === 1
          ? 'would resolve'
          : hits.length === 0
            ? 'would refuse: nothing reads 是'
            : `would refuse: 是 matches ${hits.length} elements`;
      console.log(`row ${row}: 是 page-wide = ${hits.join(', ') || '(none)'}`);
      console.log(`  → ${verdict}`);

      // Commit this row so the next one sees the cascade, whatever the old code
      // would have done. Clicking the option directly is the manual path.
      const option = [...open].find(
        ([, id]) => id.role === 'option' && id.name.replace(/\s+/g, '') === OPTION,
      );
      if (option) {
        await gate.witnessPage();
        await gate.requestWrite(['click', `@${option[0]}`], `pick 是 for row ${row}`);
        await new Promise((r) => setTimeout(r, 150));
      }
      console.log(`  #status = ${JSON.stringify(await status(channel))}\n`);
    }
  } finally {
    await channel.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
