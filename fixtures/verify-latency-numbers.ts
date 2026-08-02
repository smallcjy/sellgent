#!/usr/bin/env tsx
/**
 * The three numbers a rerun has to move, read straight off what already lands
 * on disk. No new instrumentation — `logs/operations.jsonl` and the session
 * JSONL carry all of it.
 *
 * Baseline, from the 2026-08-02 `ae-sku` run (25.5 min, 1528s across 214 ops):
 *
 *   1  stale-ref refusals          42        → single digits
 *   2  writes binding a column     83/166    → must NOT fall
 *   3  assistant rounds            163       → under 100 closes direction 2
 *
 * 1 and 2 belong together. Reading 1 alone would score "switch the column
 * dimension off" as a success, and that is the one path this deliberately did
 * not take — the column is what keeps a price out of the wrong country's cell.
 *
 * Run: npx tsx fixtures/verify-latency-numbers.ts [session.jsonl]
 *
 * With no argument it picks the session file mentioning `ae-sku` most often,
 * because `last.jsonl` gets migrated to a uuid name on the next start and a new
 * run lands in a different file again.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const OPS = process.env.LOG_FILE ?? 'logs/operations.jsonl';
const TEMPLATE = 'ae-sku';

function readJsonl(path: string): Record<string, unknown>[] {
  return readFileSync(path, 'utf-8')
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Record<string, unknown>];
      } catch {
        return []; // A truncated tail line is not a reason to report nothing.
      }
    });
}

/** The session file that talks about the template most — see the header note. */
function guessSession(): string | undefined {
  let best: { path: string; hits: number } | undefined;
  for (const name of readdirSync('sessions').filter((f) => f.endsWith('.jsonl'))) {
    const path = join('sessions', name);
    if (!statSync(path).isFile()) continue;
    const hits = (readFileSync(path, 'utf-8').match(new RegExp(TEMPLATE, 'g')) ?? []).length;
    if (hits > 0 && (!best || hits > best.hits)) best = { path, hits };
  }
  return best?.path;
}

function line(label: string, value: string, baseline: string): void {
  console.log(`  ${label.padEnd(42)} ${value.padStart(9)}   (baseline ${baseline})`);
}

/**
 * The most recent run, not every record the template ever produced.
 *
 * `logs/operations.jsonl` only ever appends, so filtering on the instruction
 * alone merges every run of the template into one segment. On the baseline log
 * that silently added four later operations and stretched the wall clock from
 * 1528s to 13387s, because a 3.3-hour idle gap sat in the middle. Splitting on
 * a gap far longer than any real think time recovers the run boundary.
 */
const RUN_GAP_MS = 15 * 60_000;

function latestRun(records: Record<string, unknown>[]): Record<string, unknown>[] {
  const sorted = records
    .filter((r) => Number.isFinite(Date.parse(String(r.timestamp))))
    .sort((a, b) => Date.parse(String(a.timestamp)) - Date.parse(String(b.timestamp)));
  if (sorted.length === 0) return records;

  let start = 0;
  for (let i = 1; i < sorted.length; i++) {
    const gap = Date.parse(String(sorted[i]!.timestamp)) - Date.parse(String(sorted[i - 1]!.timestamp));
    if (gap > RUN_GAP_MS) start = i;
  }
  return sorted.slice(start);
}

// ── 1 and 2: the operations log ───────────────────────────────────────────
const allTemplate = readJsonl(OPS).filter((r) => String(r.rawInstruction ?? '').includes(TEMPLATE));
const ops = latestRun(allTemplate);
console.log(`\n${OPS} — ${ops.length} records in the latest ${TEMPLATE} run`);
if (ops.length !== allTemplate.length) {
  console.log(
    `  (${allTemplate.length - ops.length} earlier record(s) from previous runs excluded; ` +
      `split on a gap over ${RUN_GAP_MS / 60_000} min)`,
  );
}
console.log('');

if (ops.length === 0) {
  console.log('  No template records. Has the rerun happened yet?');
} else {
  const staleRefused = ops.filter(
    (r) => r.status === 'cancelled' && /no longer the element/.test(String(r.error ?? '')),
  );
  const executed = ops.filter((r) => r.status === 'executed');
  const bound = executed.filter(
    (r) => (r.approval as { columnVerified?: boolean } | undefined)?.columnVerified === true,
  );
  const pct = executed.length > 0 ? ((100 * bound.length) / executed.length).toFixed(0) : '—';

  line('1  stale-ref refusals', String(staleRefused.length), '42, want single digits');
  line('2  writes binding a column', `${bound.length}/${executed.length}`, '83/166 = 50%, must not fall');
  console.log(`  ${''.padEnd(42)} ${(pct + '%').padStart(9)}`);

  // The wall clock, for direction 4/7.
  const stamps = ops
    .map((r) => Date.parse(String(r.timestamp)))
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => a - b);
  if (stamps.length > 1) {
    const gaps = stamps.slice(1).map((t, i) => t - stamps[i]!);
    const total = stamps[stamps.length - 1]! - stamps[0]!;
    console.log('');
    line('   wall clock across the segment', `${(total / 1000).toFixed(0)}s`, '1528s / 25.5 min');
    line('   longest single gap', `${(Math.max(...gaps) / 1000).toFixed(0)}s`, '456s');
  }

  // Whether batching is being punished, which is direction 2's real mechanism.
  const byStatus = new Map<string, number>();
  for (const r of ops) byStatus.set(String(r.status), (byStatus.get(String(r.status)) ?? 0) + 1);
  console.log(`\n  status: ${[...byStatus].map(([k, v]) => `${k}=${v}`).join('  ')}`);
}

// ── 3: the session transcript ─────────────────────────────────────────────
const sessionPath = process.argv[2] ?? guessSession();
if (!sessionPath) {
  console.log('\nNo session file mentions the template; pass one as an argument for number 3.');
} else {
  const msgs = readJsonl(sessionPath);
  let rounds = 0;
  let multi = 0;
  const writesPerRound: number[] = [];
  for (const m of msgs) {
    const calls = m.tool_calls as { function?: { arguments?: string } }[] | undefined;
    if (m.role !== 'assistant' || !calls) continue;
    rounds++;
    if (calls.length > 1) multi++;
    let writes = 0;
    for (const c of calls) {
      try {
        const argv = (JSON.parse(c.function?.arguments ?? '{}') as { command?: string[] }).command;
        if (argv && /^(fill|type|select|clear|upload)$/.test(argv[0] ?? '')) writes++;
      } catch {
        // An unparseable call tells us nothing about batching.
      }
    }
    if (writes > 0) writesPerRound.push(writes);
  }

  console.log(`\n${sessionPath} — ${msgs.length} messages\n`);
  line('3  assistant rounds', String(rounds), '163, under 100 closes direction 2');
  line('   multi-call rounds', String(multi), '32');
  if (writesPerRound.length > 0) {
    const biggest = Math.max(...writesPerRound);
    const mean = writesPerRound.reduce((a, b) => a + b, 0) / writesPerRound.length;
    line('   writes per writing round (mean)', mean.toFixed(2), '~1.4');
    line('   largest write batch', String(biggest), '8');
  }
}

console.log('');
