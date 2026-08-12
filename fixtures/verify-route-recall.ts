/**
 * Change C end-to-end: does a stored route actually shorten the next session,
 * and does it get out of the way when the page has moved on?
 *
 * Success check, all three parts. The third is the one that matters:
 *   1. a second session on the same task takes fewer rounds than the first
 *   2. no new location-class failure comes from following the hint
 *   3. with the landmarks broken, the hint disappears silently and the task
 *      still completes by exploring
 *
 * Parts 1 and 2 measure the benefit. Part 3 measures the floor — a landmark
 * checker that never fails would sail through 1 and 2 while confidently
 * clicking on a page that changed. That is the failure this whole design is
 * built to prevent, so it gets its own run.
 *
 * Run: npx tsx fixtures/verify-route-recall.ts
 */

import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, contextBudget } from '../src/runtime/config/config.js';
import { OpenAiClient } from '../src/runtime/llm/client.js';
import { resolveBrowserBinary } from '../src/harness/channel/binary.js';
import { Channel, STEALTH_ARGS } from '../src/harness/channel/channel.js';
import { Gate } from '../src/harness/gate/gate.js';
import { Perception } from '../src/harness/perception/perception.js';
import { Kernel } from '../src/harness/kernel/loop.js';
import { systemPrompt } from '../src/harness/kernel/prompt.js';
import { Session } from '../src/harness/session/session.js';
import { JsonlMemoryStore } from '../src/harness/memory/storage/jsonlMemoryStore.js';
import { MemoryService } from '../src/harness/memory/memoryService.js';
import { OperationLog } from '../src/runtime/logging/operationLog.js';

const PORT = 8478;
const BASE = `http://127.0.0.1:${PORT}`;
const ACCOUNT = '/test/profile';

/** Teaching run, then the same goal with a different value. */
const TEACH = `Open ${BASE}/product-admin.html and change the retail price to 5499. Then save it as a draft, not published.`;
const REUSE = `Open ${BASE}/product-admin.html and change the retail price to 4299. Then save it as a draft, not published.`;

/**
 * Serves fixtures/pages, with one switch: when `renamed` is on, the page's
 * heading and tab labels are rewritten so the stored landmarks no longer
 * resolve. That is a page revision, simulated at the only layer that matters
 * to a landmark — the accessible names.
 */
function servePages(state: { renamed: boolean }): Server {
  const root = join(process.cwd(), 'fixtures/pages');
  const server = createServer(async (req, res) => {
    const name = (req.url ?? '/').split('?')[0]!.replace(/^\/+/, '') || 'index.html';
    try {
      let body = (await readFile(join(root, name))).toString('utf8');
      if (state.renamed && name === 'product-admin.html') {
        body = body
          .replace('<h1>Edit product</h1>', '<h1>Product editor</h1>')
          .replace('>Basics<', '>General<')
          .replace('>Pricing<', '>Money<')
          .replace("show('basics')", "show('basics')")
          .replace('<title>Product admin — Edit product</title>', '<title>Product editor</title>');
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(body);
    } catch {
      res.writeHead(404).end('not found');
    }
  });
  server.listen(PORT, '127.0.0.1');
  return server;
}

interface RunOutcome {
  stopReason: string;
  rounds: number;
  cards: number;
  routeApplied: boolean;
  debug: string[];
  locationFailures: number;
}

/** One turn in its own session, sharing the memory file on disk. */
async function runTurn(
  memoryFile: string,
  task: string,
  answerRouteOffer: boolean,
): Promise<RunOutcome> {
  const config = loadConfig();
  const binary = resolveBrowserBinary();
  const dir = await mkdtemp(join(tmpdir(), 'sellgent-recall-'));

  const channel = new Channel({
    binaryPath: binary.path,
    sessionName: `verify-recall-${randomUUID().slice(0, 8)}`,
    timeoutMs: 30_000,
    maxOutput: 40_000,
    chromeArgs: [...STEALTH_ARGS],
  });
  const perception = new Perception(channel);
  const llm = new OpenAiClient({
    apiKey: config.llm.apiKey,
    baseURL: config.llm.baseURL,
    model: config.llm.model,
    timeoutMs: config.llm.timeoutMs,
    retry: config.retry,
  });

  let cards = 0;
  const debug: string[] = [];
  let locationFailures = 0;

  const ask = async (prompt: string): Promise<string> => {
    if (prompt.includes('Remember how to do this')) return answerRouteOffer ? 'y' : 'n';
    cards++;
    return 'y';
  };

  const memory = new MemoryService({
    store: new JsonlMemoryStore(memoryFile),
    pageContext: perception,
    llm,
    account: ACCOUNT,
    ask,
    onDebug: (m) => debug.push(m),
  });

  const kernel = new Kernel({
    llm,
    channel,
    gate: new Gate({ channel, perception, ask, permissionLevel: 'default' }),
    perception,
    log: new OperationLog(join(dir, 'operations.jsonl')),
    ui: {
      onTextDelta: () => {},
      onProgress: (purpose) => console.log(`    → ${purpose}`),
      onNotice: (m) => {
        // The judge names the class; a location failure is the one this change
        // could plausibly introduce, so it is counted rather than just printed.
        if (/did not end up as approved/i.test(m)) locationFailures++;
      },
    },
    maxRounds: config.maxRounds,
    budget: contextBudget(config.session),
    minKeepTurns: config.session.minKeepTurns,
    charsPerToken: config.session.charsPerToken,
    memory,
  });

  try {
    const result = await kernel.runTurn(Session.create(systemPrompt()), task);
    await memory.drain();
    return {
      stopReason: result.stopReason,
      rounds: result.rounds,
      cards,
      // Anchored, not a substring search: "not applied: ..." contains "applied",
      // and reading the negative case as the positive one is how a fixture
      // reports a working gate as a broken one.
      routeApplied: debug.some((d) => /^route .* applied \(score /.test(d)),
      debug,
      locationFailures,
    };
  } finally {
    await channel.close();
    await rm(dir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'sellgent-recall-mem-'));
  const memoryFile = join(dir, 'memories.jsonl');
  const state = { renamed: false };
  const pages = servePages(state);

  let failed = 0;
  const fail = (m: string): void => {
    console.log(`FAIL  ${m}`);
    failed++;
  };
  const pass = (m: string): void => console.log(`PASS  ${m}`);

  try {
    // --- 1. teach ---------------------------------------------------------
    console.log('RUN 1 — teaching (no route stored yet)\n');
    const first = await runTurn(memoryFile, TEACH, true);
    console.log(
      `\n  stopReason ${first.stopReason}  rounds ${first.rounds}  cards ${first.cards}\n`,
    );

    const stored = await new JsonlMemoryStore(memoryFile).routes(BASE, ACCOUNT);
    if (stored.length !== 1) {
      fail(`teaching run stored ${stored.length} routes, expected 1 — cannot test recall`);
      console.log(`\n${failed} CHECK(S) FAILED`);
      process.exitCode = 1;
      return;
    }
    pass('the teaching run stored a route');
    console.log(`  goal: ${stored[0]!.route!.goal}`);
    console.log(
      `  landmarks: ${stored[0]!.route!.landmarks.map((l) => `${l.role} "${l.name}"`).join(', ')}\n`,
    );

    // --- 2. reuse ---------------------------------------------------------
    console.log('RUN 2 — same goal, new session, route available\n');
    const second = await runTurn(memoryFile, REUSE, false);
    console.log(
      `\n  stopReason ${second.stopReason}  rounds ${second.rounds}  cards ${second.cards}`,
    );
    for (const d of second.debug) console.log(`  [memory] ${d}`);
    console.log('');

    second.routeApplied
      ? pass('the route passed its gates and was injected')
      : fail('the route was never injected');

    second.stopReason === 'done'
      ? pass('the second run completed')
      : fail(`the second run ended as ${second.stopReason}`);

    second.rounds < first.rounds
      ? pass(`fewer rounds with the route: ${first.rounds} → ${second.rounds}`)
      : fail(`no round reduction: ${first.rounds} → ${second.rounds}`);

    // The hard constraint from PRODUCT.md: memory shortens the path to a
    // decision, never a confirmation. Cards are per write, so they should track
    // the writes the task needs — not drop because a hint was present.
    second.cards >= 2
      ? pass(`every write still asked: ${second.cards} cards`)
      : fail(`only ${second.cards} cards — a confirmation went missing`);

    second.locationFailures === 0
      ? pass('no location-class failure while following the route')
      : fail(`${second.locationFailures} location failure(s) following the route`);

    // --- 3. the page moves on --------------------------------------------
    // The load-bearing check. Landmarks are renamed, so the stored ones cannot
    // resolve. The hint must vanish without a word and the task must still work.
    console.log('RUN 3 — landmarks renamed, route must silently step aside\n');
    state.renamed = true;
    const third = await runTurn(memoryFile, REUSE, false);
    console.log(
      `\n  stopReason ${third.stopReason}  rounds ${third.rounds}  cards ${third.cards}`,
    );
    for (const d of third.debug) console.log(`  [memory] ${d}`);
    console.log('');

    third.routeApplied
      ? fail('the stale route was injected anyway — the landmark gate did not hold')
      : pass('the stale route was not injected');

    third.debug.some((d) => d.includes('landmarks do not resolve'))
      ? pass('the skip is diagnosable (landmarks did not resolve)')
      : fail('the route was skipped for an unexplained reason');

    third.stopReason === 'done'
      ? pass('the task still completed by exploring')
      : fail(`the task ended as ${third.stopReason} once the route was dropped`);

    console.log(failed === 0 ? '\nALL CHECKS PASSED' : `\n${failed} CHECK(S) FAILED`);
    process.exitCode = failed === 0 ? 0 : 1;
  } finally {
    pages.close();
    await rm(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exit(1);
});
