import { loadConfig, contextBudget } from './config/config.js';
import { OpenAiClient } from './llm/client.js';
import { buildRegistry } from './tools/index.js';
import { MockProductStore } from './mock/mockProductStore.js';
import { HupunAdapter } from './platform/hupun/adapter.js';
import { ShopifyAdapter } from './platform/shopify/adapter.js';
import type { ProductStore } from './domain/productStore.js';
import { OperationLog } from './logging/operationLog.js';
import { JsonlSessionStore } from './session/jsonlSessionStore.js';
import { makeDefaultPolicy, makeLenientPolicy } from './agent/policy.js';
import { RejectStreak } from './agent/rejectStreak.js';
import type { RiskThresholds } from './agent/gate.js';
import { MemoryTraceSink, NoopTraceSink } from './trace/sinks.js';
import type { TraceSink } from './trace/types.js';
import { createKernel } from './kernel/kernel.js';
import { Cli } from './cli/cli.js';

/** 入口（v0.1.0）：读 config → 造实现实例 → createKernel(...) → 交 CLI。 */
async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  // 执行层：按 config.platform 三选一造 store（v0.2.1 唯一注入边界改动，不变量 1 / 2 / 验收 6 / 7）。
  // 选中真实平台但凭证缺失 → 安全回退 Mock（不变量 5 / NF-2.6），绝不带空凭证打真实 API。
  // createKernel(...) 及之后完全不变——三选一只换注入的 store 实例 + 启动 label（验收 6）。
  const makeMock = async (): Promise<ProductStore> => {
    const mock = new MockProductStore();
    await mock.load(); // Mock 启动需加载种子数据；真实平台无此步。
    return mock;
  };

  let store: ProductStore;
  let storeLabel: string;
  switch (config.platform) {
    case 'shopify': {
      if (config.shopify.shop !== '' && config.shopify.accessToken !== '') {
        store = new ShopifyAdapter({
          shop: config.shopify.shop,
          accessToken: config.shopify.accessToken,
          apiVersion: config.shopify.apiVersion,
          timeoutMs: config.shopify.timeoutMs,
          writeTimeoutMs: config.shopify.writeTimeoutMs,
          retry: config.shopify.retry,
        });
        storeLabel = 'real(shopify)';
      } else {
        store = await makeMock();
        storeLabel = 'mock(shopify creds missing)'; // 凭证缺失安全回退（NF-2.6 / 验收 7）
      }
      break;
    }
    case 'hupun': {
      if (config.erp.enabled && config.erp.appKey !== '' && config.erp.secret !== '') {
        store = new HupunAdapter({
          appKey: config.erp.appKey,
          secret: config.erp.secret,
          baseURL: config.erp.baseURL,
          timeoutMs: config.erp.timeoutMs,
          writeTimeoutMs: config.erp.writeTimeoutMs,
          retry: config.erp.retry,
        });
        storeLabel = 'real(hupun)';
      } else {
        store = await makeMock();
        storeLabel = 'mock(hupun creds missing)';
      }
      break;
    }
    default: {
      store = await makeMock();
      storeLabel = 'mock';
    }
  }
  // 启动日志：便于运维确认走哪条路——绝不打印凭证 / token（不变量 4）。
  console.error(`Platform store: ${storeLabel}`);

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

  // 只读 trace 旁路（v0.1.0）：开关注入。开 = MemoryTraceSink（进程内收集，可丢弃）；
  //   关 = NoopTraceSink（控制流与开启时一致，仅少 emit 副作用，验收 8）。
  const trace: TraceSink = config.trace.enabled
    ? new MemoryTraceSink()
    : new NoopTraceSink();

  // ★ 唯一装配入口：把散落的 new 收敛进 createKernel（不变量 2 / 验收 2）。
  const kernel = createKernel(
    {
      llm: new OpenAiClient({ ...config.llm, retry: config.retry }),
      registry: buildRegistry(),
      store,
      log,
      ask: cli.ask,
      ui: cli.buildUI(),
      sessionStore,
      maxRounds: config.maxRounds,
      budget: contextBudget(config.session),
      minKeepTurns: config.session.minKeepTurns,
      charsPerToken: config.session.charsPerToken,
      policy,
      thresholds,
      rejectStreak,
      trace,
    },
    sessionStartIndex,
  );

  await cli.start(kernel); // CLI 只接 Kernel（不再持有 Agent / RollbackService / store）
}

main().catch((err) => {
  console.error('Startup failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
