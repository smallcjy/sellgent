#!/usr/bin/env node
/**
 * Entry point. Assembly only — no logic.
 *
 * Usage: npm start
 */

import { randomUUID } from 'node:crypto';
import { loadConfig, contextBudget } from './config/config.js';
import { OpenAiClient } from './llm/client.js';
import { resolveBrowserBinary } from './channel/binary.js';
import { Channel } from './channel/channel.js';
import { Gate } from './gate/gate.js';
import { Perception } from './perception/perception.js';
import { Kernel } from './kernel/loop.js';
import { systemPrompt } from './kernel/prompt.js';
import { Session, dropTrailingIncompleteTurn } from './agent/history.js';
import { JsonlSessionStore } from './session/jsonlSessionStore.js';
import { OperationLog } from './logging/operationLog.js';
import { Cli } from './cli/cli.js';
import { dim } from './cli/style.js';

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
  const cli = new Cli(config.ctrlCExitWindowMs, config.session.inputHistoryFile, {
    current: () => gate.getPermissionLevel(),
    describe: (level) => gate.describeLevel(level),
    set: (level) => gate.setPermissionLevel(level),
  });
  const ui = cli.buildUI();

  const llm = new OpenAiClient({
    apiKey: config.llm.apiKey,
    baseURL: config.llm.baseURL,
    model: config.llm.model,
    timeoutMs: config.llm.timeoutMs,
    retry: config.retry,
  });

  // One browser session per run. A fresh name each time keeps two runs from
  // sharing page state; the user's own login comes from the Chrome profile,
  // not from the session, so nothing worth keeping is lost.
  const channel = new Channel({
    binaryPath: binary.path,
    sessionName: `sellgent-${randomUUID().slice(0, 8)}`,
    timeoutMs: config.browser?.commandTimeout ?? 30_000,
    maxOutput: 40_000,
    ...(config.browser?.profilePath ? { profile: config.browser.profilePath } : {}),
    ...(config.browser?.headed ? { headed: true } : {}),
  });

  // The gate asks through the CLI's own input reader. It must not open its own
  // reader on stdin — the CLI holds stdin in raw mode, and a second reader
  // swallows the keystrokes and leaves the terminal unusable afterwards.
  const perception = new Perception(channel);
  gate = new Gate({
    channel,
    perception,
    ask: cli.ask,
    onBeforeAsk: cli.stopSpinner,
    // A write that ran without asking still gets said out loud. The user gave up
    // the question, not the right to know what happened on their account.
    onAutoApproved: (summary) => ui.onNotice(`${summary}  (auto-approved)`),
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
  });

  // Continue the last conversation when there is one. Restoring keeps the
  // system prompt that history was produced under, so the model is not judged
  // against rules it never saw.
  const restored = await sessionStore.load();
  const session =
    restored && restored.length > 0
      ? Session.restore(systemPrompt(), dropTrailingIncompleteTurn(restored))
      : Session.create(systemPrompt());

  if (restored && restored.length > 0) {
    console.log(dim(`Continuing the last conversation (${session.turnCount()} turns).`));
  }

  // The browser outlives the process unless we say otherwise: agent-browser
  // keeps a daemon per session, and that daemon holds a Chrome. Nobody closed
  // it, so every run left a daemon and its Chrome behind for good.
  try {
    await cli.start(kernel, session);
  } finally {
    await channel.close();
  }
}

main().catch((err) => {
  console.error('Startup failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
