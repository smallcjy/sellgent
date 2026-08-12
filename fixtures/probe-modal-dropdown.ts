#!/usr/bin/env tsx
/**
 * What `browser_choose` does today on a modal dropdown, and the facts that decide
 * how to fix it.
 *
 * Part A runs the real `Gate.requestChoose` against
 * `fixtures/pages/modal-dropdown.html` — trigger reads 请选择, clicking it opens a
 * dialog, options render late, committing needs 确定. This is the shape the
 * session reports a high error rate on.
 *
 * Part B measures what a fix has to be built on. The third question is the one
 * that decides the design:
 *
 *   1. Does the trigger carry `aria-expanded`? If not, the open step's verdict is
 *      judging a dimension the page does not have.
 *   2. What does the tree look like with the dialog open — is there a node a
 *      lookup could be scoped to?
 *   3. **Do ref ids stay put when the dialog opens?** A diff over ref ids only
 *      means "newly appeared" if they do. If `snapshot -i` renumbers, a ref-id
 *      diff reports most of the page as new and the diff has to be over
 *      something else.
 *
 * Part C measures the cascade: row 1 set to 普货 makes its trigger *read* 普货, so
 * a page-wide lookup for the option on row 2 has two candidates.
 *
 * Run: npx tsx fixtures/probe-modal-dropdown.ts
 */

import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Channel } from '../src/harness/channel/channel.js';
import { Perception, type RefIdentity } from '../src/harness/perception/perception.js';
import { Gate } from '../src/harness/gate/gate.js';
import { resolveBrowserBinary } from '../src/harness/channel/binary.js';

const PAGE = pathToFileURL(join(process.cwd(), 'fixtures/pages/modal-dropdown.html')).href;

function fmt(refs: Map<string, RefIdentity>): string {
  return [...refs]
    .sort((a, b) => Number(a[0].slice(1)) - Number(b[0].slice(1)))
    .map(([ref, id]) => `    @${ref}  ${id.role} "${id.name}"`)
    .join('\n');
}

const squash = (s: string): string => s.replace(/\s+/g, '');

/** Every ref answering to this exact name, whitespace squashed. */
function byName(refs: Map<string, RefIdentity>, name: string): string[] {
  return [...refs]
    .filter(([, id]) => squash(id.name) === squash(name))
    .map(([ref, id]) => `@${ref} (${id.role})`);
}

/**
 * The trigger *button*, not the table cell wrapping it.
 *
 * `snapshot -i` reports both, with the same accessible name, because a cell's
 * name is its content. Clicking the cell hits a `td` with no handler, and the
 * dialog never opens — which is worth knowing on its own: the model reading that
 * snapshot has the same two candidates.
 */
function triggerButton(
  refs: Map<string, RefIdentity>,
  nth = 0,
): string | undefined {
  return [...refs]
    .filter(([, id]) => id.role === 'button' && id.name.includes('请选择'))
    .sort((a, b) => Number(a[0].slice(1)) - Number(b[0].slice(1)))[nth]?.[0];
}

/** `#status`, with the content-boundary markers stripped. */
async function status(channel: Channel): Promise<string> {
  const out = await channel.read(['get', 'text', '#status']);
  if (out.kind === 'refused') return '(unreadable)';
  return (
    out.result.stdout
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('---')) ?? '(empty)'
  );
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

    // ---------------------------------------------------------------- Part A
    console.log('=== A. requestChoose as it stands, row 1 → 普货, confirm 确定 ===\n');

    const before = await perception.refMap();
    const trigger = triggerButton(before);
    if (!trigger) throw new Error('fixture did not expose a 请选择 button');
    console.log(`trigger button: @${trigger}`);

    await gate.witnessPage();
    const outcome = await gate.requestChoose(
      { trigger: `@${trigger}`, option: '普货', confirm: '确定' },
      'set row 1 logistics attribute',
    );

    console.log(`\noutcome.kind = ${outcome.kind}`);
    if (outcome.kind === 'refused') {
      console.log(`reason  = ${outcome.reason}`);
      console.log(`message = ${outcome.message.split('\n')[0]}`);
    } else {
      console.log(`verdict = ${JSON.stringify(outcome.verdict)}`);
      console.log(`stdout  = ${outcome.result.stdout.split('\n')[0]}`);
    }

    // Did the page actually end up selected? The check the current success path
    // never makes.
    console.log(`\npage #status reads: "${await status(channel)}"`);

    // ---------------------------------------------------------------- Part B
    console.log('\n\n=== B. the facts a fix has to be built on ===\n');

    await channel.read(['reload']);
    const closed = await perception.refMap();
    console.log(`B0. refs with every dialog closed (${closed.size}):`);
    console.log(fmt(closed));
    console.log(`\n  确定 page-wide: ${byName(closed, '确定').join(', ') || '(none)'}`);
    console.log(`  普货 page-wide: ${byName(closed, '普货').join(', ') || '(none)'}`);
    console.log('  → hidden dialogs are absent from snapshot -i.');

    const t1 = triggerButton(closed);
    if (!t1) throw new Error('no trigger after reload');

    const attr = await channel.probe(['get', 'attr', `@${t1}`, 'aria-expanded']);
    const value =
      attr.kind === 'ran'
        ? (JSON.parse(attr.result.stdout.slice(attr.result.stdout.indexOf('{'))) as {
            data?: { value?: unknown };
          }).data?.value
        : '(unreadable)';
    console.log(`\nB1. trigger @${t1} aria-expanded = ${JSON.stringify(value)}`);
    console.log('  → the open step has no state dimension to be judged on.');

    await gate.witnessPage();
    const click = await gate.requestWrite(['click', `@${t1}`], 'open the picker');
    console.log(`\nB2. click @${t1} → ${click.kind}`);

    // Immediately, then settled. The gap is the race.
    const immediate = await perception.refMap();
    console.log(`\nB3. refs immediately after the click (${immediate.size}):`);
    console.log(`  普货 present: ${byName(immediate, '普货').join(', ') || '(none)'}`);
    console.log(`  加载中... present: ${byName(immediate, '加载中...').join(', ') || '(none)'}`);

    await new Promise((r) => setTimeout(r, 700));
    const open = await perception.refMap();
    console.log(`\nB4. refs once the options rendered (${open.size}):`);
    console.log(fmt(open));
    console.log(`\n  确定 page-wide: ${byName(open, '确定').join(', ') || '(none)'}`);
    console.log(`  普货 page-wide: ${byName(open, '普货').join(', ') || '(none)'}`);

    // The tree, as text. Is there a dialog node a lookup could be scoped to?
    const tree = await channel.read(['snapshot', '-i']);
    console.log('\nB5. the tree with the picker open:');
    if (tree.kind === 'ran') {
      console.log(
        tree.result.stdout
          .split('\n')
          .filter((l) => l.trim() && !l.trim().startsWith('---'))
          .map((l) => `    ${l}`)
          .join('\n'),
      );
    }

    // The design question.
    console.log('\nB6. do ref ids survive the open?');
    const appeared = [...open].filter(([ref]) => !closed.has(ref));
    const moved = [...open].filter(([ref, id]) => {
      const was = closed.get(ref);
      return was && (was.role !== id.role || was.name !== id.name);
    });
    console.log(`  ref ids new since B0: ${appeared.map(([r]) => `@${r}`).join(', ') || '(none)'}`);
    console.log(`  ref ids that kept their number but changed identity: ${moved.length}`);
    for (const [ref, id] of moved.slice(0, 8)) {
      const was = closed.get(ref)!;
      console.log(`    @${ref}: ${was.role} "${was.name}" → ${id.role} "${id.name}"`);
    }
    console.log(
      `\n  → ${
        moved.length === 0
          ? 'ref ids are stable; a ref-id diff means "newly appeared".'
          : 'ref ids are NOT stable; a ref-id diff is meaningless. Scope or identity instead.'
      }`,
    );

    // ---------------------------------------------------------------- Part C
    console.log('\n\n=== C. the cascade: row 1 set, then row 2 ===\n');

    // Commit row 1 by hand, through the gate, so the page is in the state the
    // second selection actually meets.
    const optionRef = [...open].find(([, id]) => squash(id.name) === '普货')?.[0];
    if (optionRef) {
      await gate.witnessPage();
      await gate.requestWrite(['click', `@${optionRef}`], 'pick 普货');
      const afterPick = await perception.refMap();
      const okRef = [...afterPick].find(
        ([, id]) => id.role === 'button' && squash(id.name) === '确定',
      )?.[0];
      if (okRef) {
        await gate.witnessPage();
        await gate.requestWrite(['click', `@${okRef}`], 'confirm');
      }
    }
    console.log(`row 1 committed? #status = "${await status(channel)}"`);

    const rest = await perception.refMap();
    console.log(`\n  普货 page-wide, everything closed: ${byName(rest, '普货').join(', ') || '(none)'}`);

    const t2 = triggerButton(rest, 1);
    if (t2) {
      await gate.witnessPage();
      await gate.requestWrite(['click', `@${t2}`], "open row 2's picker");
      await new Promise((r) => setTimeout(r, 700));
      const row2 = await perception.refMap();
      const hits = byName(row2, '普货');
      console.log(`  普货 page-wide, row 2's picker open: ${hits.join(', ')}`);
      console.log(
        `  → resolveByName would ${
          hits.length === 1 ? 'accept' : `refuse (${hits.length} matches)`
        } the option on row 2.`,
      );
    }
  } finally {
    await channel.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
