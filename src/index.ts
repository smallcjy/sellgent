#!/usr/bin/env node
/**
 * 组合根：只装配运行时依赖，不承载业务逻辑。
 *
 * 启动方式：npm start
 */

import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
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
import {
  JsonlSessionStore,
  SqliteRunStore,
} from './harness/session/jsonlSessionStore.js';
import { migrateJsonlMemoryStore } from './harness/memory/storage/migration.js';
import { SqliteMemoryStore } from './harness/memory/storage/sqliteMemoryStore.js';
import { SqliteMemorySearchIndex } from './harness/memory/storage/sqliteMemorySearchIndex.js';
import { TemplateStore } from './harness/memory/knowledge/templateStore.js';
import { KnowledgeStore } from './harness/memory/knowledge/knowledgeStore.js';
import { MemoryService } from './harness/memory/memoryService.js';
import { OperationLog } from './runtime/logging/operationLog.js';
import { Cli } from './cli/cli.js';
import { TerminalSurface } from './cli/terminalSurface.js';
import { setEnv } from './runtime/env/writer.js';

/**
 * 装配单进程运行所需的 Channel、Gate、Kernel、Memory 与 CLI，并统一管理资源生命周期。
 * 启动只创建新 Session；恢复必须由用户显式触发，退出前等待后台蒸馏并关闭浏览器 daemon。
 */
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

  // profile 不能留空：agent-browser 会因此使用临时目录，导致每次启动都丢失登录态。
  // 该目录与用户日常 Chrome 隔离，同时也是 Memory 区分同站点不同账号的账户键。
  let profile =
    config.browser?.profilePath ?? join(getBaseDir(), '.sellgent', 'chrome-profile');

  const memoryStore = new SqliteMemoryStore(config.memoryDbFile);
  const memorySearchIndex = new SqliteMemorySearchIndex(config.memoryDbFile, memoryStore);
  await migrateJsonlMemoryStore(config.memoryFile, memoryStore);
  const templateStore = new TemplateStore(config.memoryDir);
  const knowledgeStore = new KnowledgeStore(config.memoryDir, config.memoryDbFile);
  await knowledgeStore.ensureDerivedIndexes();

  // 每个 profile 固定映射到一个浏览器 session，使多次运行复用同一 daemon，
  // 避免多个进程争用 Chrome 的 SingletonLock；页面状态仍由 profile 持有。
  const sessionName = `sellgent-${createHash('sha256').update(profile).digest('hex').slice(0, 8)}`;

  const channel = new Channel({
    binaryPath: binary.path,
    sessionName,
    timeoutMs: config.browser?.commandTimeout ?? 30_000,
    maxOutput: 40_000,
    profile,
    chromeArgs: [...STEALTH_ARGS, ...(config.browser?.chromeArgs ?? [])],
    ...(config.browser?.headed ? { headed: true } : {}),
  });

  // Gate 必须复用终端的输入读取器。CLI 以 raw mode 独占 stdin，第二个读取器会
  // 抢走按键并破坏后续终端交互。
  const perception = new Perception(channel);
  const terminal = new TerminalSurface(config.session.inputHistoryFile);
  const ui = terminal.buildUI();

  // Memory 先于 Gate 装配，以接收 Gate 上报的纠正；它只能补充上下文和保存纠正，
  // 不能签发批准或绕过 Gate 执行写入。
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

  const gate = new Gate({
    channel,
    perception,
    ask: (prompt) => terminal.ask(prompt),
    onBeforeAsk: () => terminal.stopSpinner(),
    // 自动批准只省略询问，不省略告知；用户仍应知道账号上发生了什么。
    onAutoApproved: (summary) => ui.onNotice(`${summary}  (auto-approved)`),
    onCorrection: (correction, proposed) => memory.observeCorrection(correction, proposed),
    permissionLevel: config.gate.permissionLevel,
  });

  const cli = new Cli({
    terminal,
    exitWindowMs: config.ctrlCExitWindowMs,
    permissions: {
      current: () => gate.getPermissionLevel(),
      describe: (level) => gate.describeLevel(level),
      set: (level) => {
        gate.setPermissionLevel(level);
        void setEnv('PERMISSION_LEVEL', level).catch(() => {
          ui.onNotice('Could not save the permission level — it will reset to default on restart.');
        });
      },
    },
    memory: memoryStore,
    profile: {
      current: () => profile,
      set: (path) => {
        const resolvedPath = path === 'default'
          ? join(getBaseDir(), '.sellgent', 'chrome-profile')
          : path;
        profile = resolvedPath;
        channel.setProfile(resolvedPath);
        void setEnv('BROWSER_PROFILE_PATH', resolvedPath);
      },
    },
    templateStore,
    llm,
    account: profile,
  });

  const sessionStore = new JsonlSessionStore(config.session.sessionFile);
  const runStore = new SqliteRunStore(
    join(dirname(config.session.sessionFile), 'run-state.sqlite'),
  );
  const kernel = new Kernel({
    llm,
    channel,
    gate,
    perception,
    sessionStore,
    runStore,
    log: new OperationLog(config.logFile),
    ui,
    maxRounds: config.maxRounds,
    runBudget: {
      activeTimeMs: config.runBudget.activeTimeMs,
      providerTokens: config.runBudget.providerTokens,
      ...(config.runBudget.money
        ? {
            moneyMicrosUsd: config.runBudget.money.limitUsd * 1_000_000,
            pricing: {
              inputUsdPerMillionTokens: config.runBudget.money.inputUsdPerMillionTokens,
              outputUsdPerMillionTokens: config.runBudget.money.outputUsdPerMillionTokens,
            },
          }
        : {}),
    },
    budget: contextBudget(config.session),
    minKeepTurns: config.session.minKeepTurns,
    charsPerToken: config.session.charsPerToken,
    memory,
  });

  // 启动始终创建新会话；只有用户显式执行 `/resume` 才恢复历史，避免静默加载
  // “碰巧最新”的会话。
  const sessionHandle = await sessionStore.create();
  const session = Session.create(systemPrompt());

  // agent-browser 的 daemon 和 Chrome 不会随本进程自动退出，必须在 finally 中关闭。
  try {
    await cli.start(
      kernel,
      session,
      sessionHandle.id,
      sessionStore,
      runStore,
      {
        budget: contextBudget(config.session),
        charsPerToken: config.session.charsPerToken,
      },
    );
  } finally {
    // 蒸馏在后台运行；先 drain，避免退出时丢失最后一轮刚记录的纠正。
    await memory.drain();
    await channel.close();
  }
}

main().catch((err) => {
  console.error('Startup failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
