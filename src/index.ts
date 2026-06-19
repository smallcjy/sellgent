import { loadConfig } from './config/config.js';
import { OpenAiClient } from './llm/client.js';
import { buildRegistry } from './tools/index.js';
import { MockProductStore } from './mock/mockProductStore.js';
import { OperationLog } from './logging/operationLog.js';
import { Agent } from './agent/loop.js';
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

  const cli = new Cli();

  const agent = new Agent({
    llm: new OpenAiClient({ ...config.llm, retry: config.retry }),
    registry: buildRegistry(),
    store,
    log: new OperationLog(config.logFile),
    ask: cli.ask,
    ui: cli.buildUI(),
    maxRounds: config.maxRounds,
  });

  await cli.start(agent);
}

main().catch((err) => {
  console.error('Startup failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
