/**
 * Read the real session file a browser run just produced and check that the
 * observation lifecycle does what it claims on it.
 *
 * This is the "run it in a real browser" half of the success check. The fixture
 * test proves the logic; this proves the logic fires on what the model and the
 * browser actually produced — real argv, real snapshot sizes, real turn shapes.
 *
 * Usage: npx tsx fixtures/verify-real-session.ts [path-to-session.jsonl]
 */

import { readFile } from 'node:fs/promises';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import {
  Session,
  dropTrailingIncompleteTurn,
  observationKey,
} from '../src/harness/session/session.js';

const path = process.argv[2] ?? 'sessions/last.jsonl';

async function main() {
  const raw = await readFile(path, 'utf8');
  const messages: ChatCompletionMessageParam[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      messages.push(JSON.parse(line) as ChatCompletionMessageParam);
    } catch {
      // half-written trailing line, same as the store's own loader
    }
  }

  const session = Session.restore('', dropTrailingIncompleteTurn(messages));

  // What the model actually asked the browser for, in order.
  const commands: Array<{ id: string; argv: readonly string[]; key?: string }> = [];
  for (const m of session.all()) {
    if (m.role !== 'assistant' || !('tool_calls' in m) || !m.tool_calls) continue;
    for (const tc of m.tool_calls) {
      if (tc.type !== 'function') continue;
      try {
        const args = JSON.parse(tc.function.arguments || '{}') as { command?: unknown };
        if (Array.isArray(args.command)) {
          const argv = args.command as string[];
          const key = observationKey(argv);
          commands.push({ id: tc.id, argv, ...(key ? { key } : {}) });
        }
      } catch {
        /* skip */
      }
    }
  }

  console.log(`=== ${path} ===`);
  console.log(`${session.all().length} messages, ${session.turnCount()} turns\n`);

  console.log('Commands the model sent:');
  for (const c of commands) {
    console.log(
      `  ${c.argv.join(' ').padEnd(38)} ${c.key ? `key="${c.key}"` : '(not collapsible)'}`,
    );
  }

  const before = session
    .all()
    .filter((m) => m.role === 'tool')
    .map((m) => (typeof m.content === 'string' ? m.content.length : 0));

  const { view, collapsed, trimmed } = session.viewForLlm({
    budget: 100_000,
    minKeepTurns: 2,
    charsPerToken: 4,
  });

  const toolsInView = view.filter((m) => m.role === 'tool');
  const collapsedLines = toolsInView.filter(
    (m) => typeof m.content === 'string' && m.content.startsWith('[superseded observation'),
  );

  const charsOf = (ms: ChatCompletionMessageParam[]) =>
    ms.reduce((s, m) => s + (typeof m.content === 'string' ? m.content.length : 0), 0);

  console.log(`\nTool results on disk:   ${before.length}  (sizes: ${before.join(', ')})`);
  console.log(`Collapsed in the view:  ${collapsed}`);
  console.log(`Turns evicted:          ${trimmed}`);
  console.log(
    `Chars sent to model:    ${charsOf(view)}  (was ${charsOf(session.all())} uncollapsed)`,
  );

  for (const line of collapsedLines) {
    console.log(`\n  ${line.content as string}`);
  }

  // The one thing that must hold no matter what the run happened to contain.
  const onDisk = session.all().filter((m) => m.role === 'tool');
  const untouched = onDisk.every(
    (m, i) => (typeof m.content === 'string' ? m.content.length : 0) === before[i],
  );
  console.log(
    `\n${untouched ? 'PASS' : 'FAIL'}  full history untouched — the session file still holds every snapshot in full`,
  );

  const repeated = new Map<string, number>();
  for (const c of commands) {
    if (c.key) repeated.set(c.key, (repeated.get(c.key) ?? 0) + 1);
  }
  const supersedable = [...repeated.values()].reduce((s, n) => s + (n - 1), 0);
  console.log(
    `${collapsed === supersedable ? 'PASS' : 'FAIL'}  collapsed ${collapsed}, ` +
      `expected ${supersedable} (one per repeat of the same observation key)`,
  );

  process.exitCode = untouched && collapsed === supersedable ? 0 : 1;
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
});
