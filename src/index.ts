import { loadConfig, contextBudget } from './config/config.js';
import { OpenAiClient } from './llm/client.js';
import { buildRegistry } from './tools/index.js';
import { MockProductStore } from './mock/mockProductStore.js';
import { OperationLog } from './logging/operationLog.js';
import { JsonlSessionStore } from './session/jsonlSessionStore.js';
import { Agent } from './agent/loop.js';
import { RollbackService } from './agent/rollback.js';
import { makeDefaultPolicy, makeLenientPolicy } from './agent/policy.js';
import { RejectStreak } from './agent/rejectStreak.js';
import type { RiskThresholds } from './agent/gate.js';
import { Cli } from './cli/cli.js';

/** 入口：装配依赖、启动 CLI。 */
async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  // 执行层：加载 Mock 商品数据。
  const store = new MockProductStore();
  await store.load();

  const cli = new Cli(config.ctrlCExitWindowMs);
  const sessionStore = new JsonlSessionStore(config.session.sessionFile);
  const log = new OperationLog(config.logFile);

  // 'undo session' 的本进程起点：启动时审计中已有的 executed 写条数（spec §6 范围定档）。
  const sessionStartIndex = (await log.executedWrites()).length;

  // 管控契约层装配（v0.0.6）：按 config 选 policy 实例，Agent / RollbackService 共用同一套
  //   policy + thresholds（回滚逆向写复用同一分级，不变量 5 / NF-1.6）。
  const policy =
    config.gate.policy === 'lenient'
      ? makeLenientPolicy()
      : makeDefaultPolicy(config.gate.lowAutoApprove);
  const thresholds: RiskThresholds = {
    priceDropHighPct: config.gate.priceDropHighPct,
    priceDropGatePct: config.gate.priceDropGatePct,
    stockChangeHighPct: config.gate.stockChangeHighPct,
  };
  const rejectStreak = new RejectStreak(config.gate.rejectThreshold);

  const rollback = new RollbackService(
    { store, log, ask: cli.ask, ui: cli.buildUI(), policy, thresholds },
    sessionStartIndex,
  );

  const agent = new Agent({
    llm: new OpenAiClient({ ...config.llm, retry: config.retry }),
    registry: buildRegistry(),
    store,
    log,
    ask: cli.ask,
    ui: cli.buildUI(),
    maxRounds: config.maxRounds,
    sessionStore,
    budget: contextBudget(config.session),
    minKeepTurns: config.session.minKeepTurns,
    charsPerToken: config.session.charsPerToken,
    policy,
    thresholds,
    rejectStreak,
  });

  await cli.start(agent, sessionStore, rollback);
}

main().catch((err) => {
  console.error('Startup failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
