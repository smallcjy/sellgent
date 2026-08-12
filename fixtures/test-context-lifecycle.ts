/**
 * Context lifecycle check.
 *
 * Success check (the one sentence this change was declared against):
 *   5 rounds each snapshot the same page with a ~10k-char result. At round 5,
 *   viewForLlm({budget: 50k}) returns 1 full snapshot + 4 collapsed index lines,
 *   total < 5k tokens, all 5 turns still present, and the Product ID read in
 *   round 1 still readable in the view.
 *
 * Baseline (before the change): 5 full snapshots, 12,531 tokens, no collapsing.
 */

import { Session, dropTrailingIncompleteTurn } from '../src/harness/session/session.js';

const SYSTEM_PROMPT = 'You are a test assistant.';
const FAKE_SNAPSHOT_SIZE = 10_000;

function makeFakeSnapshot(turnNum: number): string {
  const base = `[turn ${turnNum} snapshot of products/12345]\n`;
  const padding = 'x'.repeat(FAKE_SNAPSHOT_SIZE - base.length - 50);
  return base + padding + '\nProduct ID: 12345, Title: iPhone 15';
}

function snapshotTurn(session: Session, i: number, argv: string[], result: string) {
  session.addUser(`Show me the product page (round ${i})`);
  session.addAssistant({
    role: 'assistant',
    content: null,
    tool_calls: [
      {
        id: `call_${i}`,
        type: 'function',
        function: {
          name: 'browser',
          arguments: JSON.stringify({ command: argv, purpose: 'see the page' }),
        },
      },
    ],
  });
  session.addToolResult(`call_${i}`, result);
}

function report(label: string, session: Session, budget: number) {
  const { view, trimmed, collapsed } = session.viewForLlm({
    budget,
    minKeepTurns: 2,
    charsPerToken: 4,
  });

  const toolResults = view.filter((m) => m.role === 'tool');
  const fullSnapshots = toolResults.filter(
    (m) => (m.content as string).length > 1000,
  );
  const collapsedLines = toolResults.filter((m) =>
    (m.content as string).startsWith('[superseded observation'),
  );
  const chars = view.reduce(
    (sum, m) => sum + (typeof m.content === 'string' ? m.content.length : 0),
    0,
  );

  console.log(`\n=== ${label} ===`);
  console.log(`messages in view: ${view.length}   turns: ${session.turnCount()}`);
  console.log(`tool results: ${toolResults.length}`);
  console.log(`  full (>1000 chars): ${fullSnapshots.length}`);
  console.log(`  collapsed:          ${collapsedLines.length}`);
  console.log(`collapsed count reported: ${collapsed}`);
  console.log(`trimmed (turns evicted): ${trimmed}`);
  console.log(`estimated tokens: ${(chars / 4).toFixed(0)}`);
  if (collapsedLines.length > 0) {
    console.log(`\nan index line reads:\n  ${collapsedLines[0].content as string}`);
  }
  return { view, trimmed, collapsed, fullSnapshots, collapsedLines, tokens: chars / 4 };
}

function main() {
  let failures = 0;
  const check = (name: string, pass: boolean, detail: string) => {
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name} — ${detail}`);
    if (!pass) failures++;
  };

  // ── The declared success check ──
  const s = Session.create(SYSTEM_PROMPT);
  for (let i = 1; i <= 5; i++) {
    snapshotTurn(s, i, ['snapshot', '-i'], makeFakeSnapshot(i));
  }
  const r = report('5x same-page snapshot, budget 50k', s, 50_000);

  console.log('');
  check('one full snapshot survives', r.fullSnapshots.length === 1,
    `got ${r.fullSnapshots.length}`);
  check('four collapsed to index lines', r.collapsedLines.length === 4,
    `got ${r.collapsedLines.length}`);
  check('the surviving one is the newest',
    (r.fullSnapshots[0]?.content as string)?.includes('turn 5 snapshot'),
    'looking for "turn 5 snapshot"');
  check('total under 5k tokens', r.tokens < 5000, `${r.tokens.toFixed(0)} tokens`);
  check('all 5 turns still present, nothing evicted', r.trimmed === false && s.turnCount() === 5,
    `trimmed=${r.trimmed} turns=${s.turnCount()}`);
  check('Product ID still readable in the view',
    r.view.some((m) => typeof m.content === 'string' && m.content.includes('Product ID: 12345')),
    'the fact survives in the newest copy');
  check('full history untouched',
    s.all().filter((m) => m.role === 'tool').every((m) => (m.content as string).length > 1000),
    'viewForLlm must not mutate full');

  // ── Different targets are different objects: no collapsing ──
  const d = Session.create(SYSTEM_PROMPT);
  snapshotTurn(d, 1, ['get', 'text', '@e5'], makeFakeSnapshot(1));
  snapshotTurn(d, 2, ['get', 'text', '@e9'], makeFakeSnapshot(2));
  const dr = report('two different read targets', d, 50_000);
  console.log('');
  check('different targets both kept in full', dr.fullSnapshots.length === 2,
    `got ${dr.fullSnapshots.length}`);

  // ── Writes and small reads never collapse ──
  const w = Session.create(SYSTEM_PROMPT);
  snapshotTurn(w, 1, ['fill', '@e2', '5499'], 'x'.repeat(2000));
  snapshotTurn(w, 2, ['fill', '@e2', '5499'], 'x'.repeat(2000));
  snapshotTurn(w, 3, ['get', 'url'], 'https://shop.example/products/12345');
  snapshotTurn(w, 4, ['get', 'url'], 'https://shop.example/products/12345');
  const wr = report('repeated write + repeated small read', w, 50_000);
  console.log('');
  check('a repeated write is never collapsed', wr.collapsed === 0,
    `collapsed=${wr.collapsed} (writes are historical facts)`);

  // ── Flags are ignored: snapshot -i and snapshot are the same object ──
  const f = Session.create(SYSTEM_PROMPT);
  snapshotTurn(f, 1, ['snapshot', '-i'], makeFakeSnapshot(1));
  snapshotTurn(f, 2, ['snapshot'], makeFakeSnapshot(2));
  const fr = report('snapshot -i then snapshot', f, 50_000);
  console.log('');
  check('flag variants share one identity', fr.collapsed === 1,
    `collapsed=${fr.collapsed} (dead refs either way)`);

  // ── Restore path: collapsing must work on a session read back from disk ──
  // The identity comes from tool_calls already in the history, so this needs no
  // extra state — but that is a claim worth checking rather than asserting.
  const persisted = s.snapshot();
  const restored = Session.restore(SYSTEM_PROMPT, dropTrailingIncompleteTurn(persisted));
  const rr = report('same 5 turns, restored from disk', restored, 50_000);
  console.log('');
  check('restored session collapses identically', rr.collapsed === 4,
    `collapsed=${rr.collapsed}`);

  // ── Budget eviction still works after collapsing ──
  const b = Session.create(SYSTEM_PROMPT);
  for (let i = 1; i <= 20; i++) {
    snapshotTurn(b, i, ['get', 'text', `@e${i}`], makeFakeSnapshot(i));
  }
  const br = report('20 distinct reads, budget 10k (collapse cannot help)', b, 10_000);
  console.log('');
  check('falls back to evicting turns when collapsing is not enough', br.trimmed === true,
    `trimmed=${br.trimmed}`);

  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main();
