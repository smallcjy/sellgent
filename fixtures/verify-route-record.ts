/**
 * Change B end-to-end: a real browser, a real write, a real route stored.
 *
 * Success check for change B:
 *   run a task that writes → answer "y" → the route is on disk with a goal, a
 *   path free of selectors, and landmarks that resolve on the page it was
 *   captured on.
 *
 * The harness stands in for the human at two prompts: the gate's confirmation
 * card (answered "y") and the route offer (answered "y"). Everything else is
 * the real thing — real model, real Chrome, real gate, real store.
 *
 * Run: npx tsx fixtures/verify-route-record.ts
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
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
import { checkLandmarks } from '../src/harness/memory/retrieval/landmark.js';

// The task needs the shape route memory is for: a field behind a tab behind a
// collapsed section, and two save buttons where the wrong one is the obvious
// one. Public sites do not have that shape — a search box or a one-page form is
// a single obvious step, and `distillRoute` declines those on purpose. That is
// correct behaviour, and it makes them useless for verifying storage.
//
// So the shape is a local fixture page, served over HTTP rather than opened as
// file://. A file:// URL has an opaque origin that serialises to "null", and
// `originOf` rejects that on purpose — one shared scope for every local file
// would leak one page's routes to all the others.
const PORT = 8477;
const BASE = `http://127.0.0.1:${PORT}`;
const TASK =
  `Open ${BASE}/product-admin.html and change the retail price to 5499. ` +
  'Then save it as a draft, not published.';
const TASK_ORIGIN = BASE;
const OTHER_PAGE = `${BASE}/failure-modes.html`;

/** Serve fixtures/pages so the fixture has a real origin. */
function servePages(): Server {
  const root = join(process.cwd(), 'fixtures/pages');
  const server = createServer(async (req, res) => {
    const name = (req.url ?? '/').split('?')[0]!.replace(/^\/+/, '') || 'index.html';
    try {
      const body = await readFile(join(root, name));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(body);
    } catch {
      res.writeHead(404).end('not found');
    }
  });
  server.listen(PORT, '127.0.0.1');
  return server;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const dir = await mkdtemp(join(tmpdir(), 'sellgent-routerec-'));
  const memoryFile = join(dir, 'memories.jsonl');
  const account = '/test/profile';

  const pages = servePages();
  const binary = resolveBrowserBinary();
  const channel = new Channel({
    binaryPath: binary.path,
    sessionName: `verify-route-${randomUUID().slice(0, 8)}`,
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

  const prompts: string[] = [];
  const notices: string[] = [];
  const ask = async (prompt: string): Promise<string> => {
    prompts.push(prompt.trim());
    return 'y';
  };

  const store = new JsonlMemoryStore(memoryFile);
  const memory = new MemoryService({
    store,
    pageContext: perception,
    llm,
    account,
    ask,
    onNotice: (m) => notices.push(m),
    onDebug: (m) => console.log(`  [memory] ${m}`),
  });

  const gate = new Gate({
    channel,
    perception,
    ask,
    permissionLevel: 'default',
  });

  const kernel = new Kernel({
    llm,
    channel,
    gate,
    perception,
    log: new OperationLog(join(dir, 'operations.jsonl')),
    ui: {
      onTextDelta: () => {},
      onProgress: (purpose) => console.log(`  → ${purpose}`),
      onNotice: (m) => notices.push(m),
    },
    maxRounds: config.maxRounds,
    budget: contextBudget(config.session),
    minKeepTurns: config.session.minKeepTurns,
    charsPerToken: config.session.charsPerToken,
    memory,
  });

  try {
    console.log(`Task: ${TASK}\n`);
    const result = await kernel.runTurn(Session.create(systemPrompt()), TASK);
    console.log(`\nstopReason: ${result.stopReason}   rounds: ${result.rounds}`);
    await memory.drain();

    console.log('\nPrompts the harness answered:');
    for (const p of prompts) console.log(`  "${p}"`);
    if (notices.length) {
      console.log('\nNotices:');
      for (const n of notices) console.log(`  ${n}`);
    }

    // --- checks -----------------------------------------------------------
    let failed = 0;
    const fail = (m: string): void => {
      console.log(`FAIL  ${m}`);
      failed++;
    };
    const pass = (m: string): void => console.log(`PASS  ${m}`);

    const offered = prompts.some((p) => p.includes('Remember how to do this'));
    offered ? pass('the route offer was made') : fail('the route offer never appeared');

    const routes = await store.routes(TASK_ORIGIN, account);
    if (routes.length !== 1) {
      fail(`expected 1 route on disk, found ${routes.length}`);
    } else {
      const r = routes[0]!.route!;
      pass('one route stored');
      console.log(`\n  goal:      ${r.goal}`);
      console.log(`  path:      ${r.path}`);
      console.log(`  landmarks: ${r.landmarks.map((l) => `${l.role} "${l.name}"`).join(', ')}`);
      console.log(`  capturedAt: ${r.capturedAt}\n`);

      r.landmarks.length >= 2
        ? pass(`${r.landmarks.length} landmarks stored`)
        : fail(`only ${r.landmarks.length} landmark(s) stored`);

      // The stored route must be usable by code, which means no refs and no
      // selectors — a stored selector is a silent failure next session.
      /@e\d+|xpath=|css=/i.test(r.path)
        ? fail('the path carries element references')
        : pass('the path is free of element references');

      // The landmarks have to resolve on the page they were captured on. If they
      // do not, the route can never be injected and storing it was pointless.
      const opened = await channel.read(['open', r.capturedAt]);
      if (opened.kind === 'refused') {
        fail(`could not reopen ${r.capturedAt}`);
      } else {
        const snap = await perception.structure();
        checkLandmarks(snap.text, r.landmarks)
          ? pass('the landmarks resolve on the page they were captured on')
          : fail('the landmarks do NOT resolve on their own page');

        // And they must not resolve elsewhere on the site, or the gate would
        // accept a page the route was never learned on.
        await channel.read(['open', OTHER_PAGE]);
        const other = await perception.structure();
        checkLandmarks(other.text, r.landmarks)
          ? fail('the landmarks also resolve on a different page (false positive)')
          : pass('the landmarks are rejected on a different page');
      }

      // A route must never come back through the page-recall path: that path has
      // no landmark gate behind it.
      const recalled = await store.recall(TASK_ORIGIN, account);
      recalled.some((e) => e.kind === 'route')
        ? fail('a route leaked into page recall')
        : pass('routes stay out of page recall');
    }

    console.log(failed === 0 ? '\nALL CHECKS PASSED' : `\n${failed} CHECK(S) FAILED`);
    process.exitCode = failed === 0 ? 0 : 1;
  } finally {
    await channel.close();
    pages.close();
    await rm(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exit(1);
});
