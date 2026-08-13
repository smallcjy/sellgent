#!/usr/bin/env node
/**
 * Entry point. Assembly only — no logic.
 *
 * Usage: npm start
 */

import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { loadConfig, contextBudget } from './runtime/config/config.js';
import { getBaseDir } from './runtime/env/baseDir.js';
import { createEmbeddingClient, DashscopeRerankClient, OpenAiClient } from './runtime/llm/client.js';
import { resolveBrowserBinary } from './harness/channel/binary.js';
import { Channel, STEALTH_ARGS } from './harness/channel/channel.js';
import { Gate } from './harness/gate/gate.js';
import { Perception } from './harness/perception/perception.js';
import { Kernel } from './harness/kernel/loop.js';
import { systemPrompt } from './harness/kernel/prompt.js';
import { Session } from './harness/session/session.js';
import { JsonlSessionStore } from './harness/session/jsonlSessionStore.js';
import { migrateJsonlMemoryStore } from './harness/memory/storage/migration.js';
import { SqliteMemoryStore } from './harness/memory/storage/sqliteMemoryStore.js';
import { SqliteMemorySearchIndex } from './harness/memory/storage/sqliteMemorySearchIndex.js';
import { TemplateStore } from './harness/memory/knowledge/templateStore.js';
import { KnowledgeStore } from './harness/memory/knowledge/knowledgeStore.js';
import { MemoryService } from './harness/memory/memoryService.js';
import { OperationLog } from './runtime/logging/operationLog.js';
import { Cli } from './cli/cli.js';
import { setEnv } from './runtime/env/writer.js';

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    console.error(
      'Configuration error:',
      error instanceof Error ? error.message : String(error),
    );
    console.error('');
    console.error('Copy .env.example to .env and set LLM_API_KEY, LLM_BASE_URL, LLM_MODEL.');
    process.exit(1);
  }

  const binary = resolveBrowserBinary();

  // The gate owns the permission level; the CLI reads and sets it through this
  // adapter. Assembly order forces the indirection — the CLI is built first
  // because the gate needs its `ask` — and the indirection is right anyway: the
  // terminal surface should not hold the object that issues approval credentials.
  let gate: Gate;
  let channel: Channel;

  const llm = new OpenAiClient({
    apiKey: config.llm.apiKey,
    baseURL: config.llm.baseURL,
    model: config.llm.model,
    timeoutMs: config.llm.timeoutMs,
    retry: config.retry,
  });
  const embedding = config.embedding
    ? createEmbeddingClient(config.embedding.provider, {
        apiKey: config.embedding.apiKey,
        baseURL: config.embedding.baseURL,
        model: config.embedding.model,
        dimensions: config.embedding.dimensions,
        version: config.embedding.version,
        timeoutMs: config.embedding.timeoutMs,
        retry: config.retry,
      })
    : undefined;
  const reranker = config.rerank
    ? new DashscopeRerankClient({
        apiKey: config.rerank.apiKey,
        baseURL: config.rerank.baseURL,
        model: config.rerank.model,
        version: config.rerank.version,
        timeoutMs: config.rerank.timeoutMs,
        retry: config.retry,
      })
    : undefined;

  // The profile defaults to a directory of our own rather than staying unset.
  // Unset means a throwaway directory, so every run started logged out — and
  // logging in again each time is the one cost the user notices most. This
  // profile is separate from the user's day-to-day Chrome: signing in here
  // touches no cookie or history of theirs.
  // The profile is also the account key for memory: it is what decides which
  // login the pages are under, so two profiles on one site are two accounts.
  let profile =
    config.browser?.profilePath ?? join(getBaseDir(), '.sellgent', 'chrome-profile');

  const memoryStore = new SqliteMemoryStore(config.memoryDbFile);
  const memorySearchIndex = new SqliteMemorySearchIndex(config.memoryDbFile, memoryStore);
  await migrateJsonlMemoryStore(config.memoryFile, memoryStore);
  const templateStore = new TemplateStore(config.memoryDir);
  const knowledgeStore = new KnowledgeStore(config.memoryDir, config.memoryDbFile);
  await knowledgeStore.ensureDerivedIndexes();
  const cli = new Cli(
    config.ctrlCExitWindowMs,
    config.session.inputHistoryFile,
    {
      current: () => gate.getPermissionLevel(),
      describe: (level) => gate.describeLevel(level),
      set: (level) => {
        gate.setPermissionLevel(level);
        // Persist for the next startup, the same way /profile does. Without this
        // the level lived only in this process: the gate was switched, the .env
        // was not, and the next loadConfig read PERMISSION_LEVEL back as absent
        // — so the level silently reverted to `default` on every restart.
        // A failed write must not take the session down, but it must not pass
        // for success either: the user is owed the knowledge that the level
        // they just set is not the one they will get next time.
        void setEnv('PERMISSION_LEVEL', level).catch(() => {
          ui.onNotice('Could not save the permission level — it will reset to default on restart.');
        });
      },
    },
    memoryStore,
    {
      current: () => profile,
      set: (path) => {
        // Resolve "default" to the actual default path
        const resolvedPath = path === 'default'
          ? join(getBaseDir(), '.sellgent', 'chrome-profile')
          : path;

        profile = resolvedPath;
        // Update the channel's session profile so it takes effect immediately
        channel['sessionProfile'] = resolvedPath;
        // Persist to .env for next startup
        setEnv('BROWSER_PROFILE_PATH', resolvedPath);
      },
    },
    templateStore,
    llm,
    profile, // account parameter
  );
  const ui = cli.buildUI();

  // One browser session per profile. Deriving the session name from the profile
  // path ensures multiple runs reuse the same daemon instead of spawning new ones
  // that compete for the profile's SingletonLock. Page state comes from the
  // profile (cookies, localStorage), not the session name.
  const sessionName = `sellgent-${createHash('sha256').update(profile).digest('hex').slice(0, 8)}`;

  channel = new Channel({
    binaryPath: binary.path,
    sessionName,
    timeoutMs: config.browser?.commandTimeout ?? 30_000,
    maxOutput: 40_000,
    profile,
    chromeArgs: [...STEALTH_ARGS, ...(config.browser?.chromeArgs ?? [])],
    ...(config.browser?.headed ? { headed: true } : {}),
  });

  // The gate asks through the CLI's own input reader. It must not open its own
  // reader on stdin — the CLI holds stdin in raw mode, and a second reader
  // swallows the keystrokes and leaves the terminal unusable afterwards.
  const perception = new Perception(channel);

  // Memory is assembled before the gate because the gate reports corrections to
  // it. It only ever adds context and files away corrections — every write still
  // goes through the same gate, and nothing here can approve anything.
  const memory = new MemoryService({
    store: memoryStore,
    searchIndex: memorySearchIndex,
    ...(embedding ? { embedding } : {}),
    ...(reranker && config.rerank
      ? {
          reranker,
          rerankPolicy: {
            candidateLimit: config.rerank.candidateLimit,
            minScore: config.rerank.minScore,
            maxResults: config.rerank.maxResults,
          },
        }
      : {}),
    templateStore,
    knowledgeStore,
    memoryDir: config.memoryDir,
    budget: contextBudget(config.session),
    charsPerToken: config.session.charsPerToken,
    pageContext: perception,
    llm,
    account: profile,
    onNotice: (message) => ui.onNotice(message),
  });

  gate = new Gate({
    channel,
    perception,
    ask: cli.ask,
    onBeforeAsk: cli.stopSpinner,
    // A write that ran without asking still gets said out loud. The user gave up
    // the question, not the right to know what happened on their account.
    onAutoApproved: (summary) => ui.onNotice(`${summary}  (auto-approved)`),
    onCorrection: (correction, proposed) => memory.observeCorrection(correction, proposed),
    permissionLevel: config.gate.permissionLevel,
  });

  const sessionStore = new JsonlSessionStore(config.session.sessionFile);
  const kernel = new Kernel({
    llm,
    channel,
    gate,
    perception,
    sessionStore,
    log: new OperationLog(config.logFile),
    ui,
    maxRounds: config.maxRounds,
    budget: contextBudget(config.session),
    minKeepTurns: config.session.minKeepTurns,
    charsPerToken: config.session.charsPerToken,
    memory,
  });

  // A startup begins a fresh conversation. `/resume` is an explicit CLI action:
  // the user chooses which saved transcript becomes active, rather than the
  // process silently reviving whichever file happened to be newest.
  await sessionStore.create();
  const session = Session.create(systemPrompt());

  // The browser outlives the process unless we say otherwise: agent-browser
  // keeps a daemon per session, and that daemon holds a Chrome. Nobody closed
  // it, so every run left a daemon and its Chrome behind for good.
  try {
    await cli.start(
      kernel,
      session,
      sessionStore,
      {
        budget: contextBudget(config.session),
        charsPerToken: config.session.charsPerToken,
      },
    );
  } finally {
    // Distillation runs in the background, so a correction typed on the last
    // turn would be lost if we exited straight away.
    await memory.drain();
    await channel.close();
  }
}

main().catch((err) => {
  console.error('Startup failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
