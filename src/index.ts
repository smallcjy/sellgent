import { loadConfig, checkConfig, contextBudget } from './config/config.js';
import { OpenAiClient } from './llm/client.js';
import { buildRegistry } from './tools/index.js';
import { MockProductStore } from './mock/mockProductStore.js';
import { MockOrderStore } from './mock/mockOrderStore.js';
import { ShopifyAdapter } from './platform/shopify/adapter.js';
import type { ProgressInfo } from './platform/shopify/adapter.js';
import { ShopifyOrderAdapter } from './platform/shopify/orderAdapter.js';
import type { OrderProgressInfo } from './platform/shopify/orderAdapter.js';
import { ReconcilingOperationLog } from './platform/shopify/reconcileWiring.js';
import { fetchShopifyToken } from './platform/shopify/token.js';
import { setEnv } from './env/writter.js';
import type { ProductStore } from './domain/productStore.js';
import type { OrderStore } from './domain/orderStore.js';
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
    await checkConfig(config);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  // CLI + UI 通道先建：store 构造（Shopify 分页进度回调）与内核共用同一 UI（验收 6）。
  const cli = new Cli(config.ctrlCExitWindowMs, config.session.inputHistoryFile);
  const ui = cli.buildUI();

  // 执行层：按 config.platform 二选一造 store（唯一注入边界，不变量 1 / 2 / 验收 6 / 7）。
  // 选中真实平台但凭证缺失 → 安全回退 Mock（不变量 5 / NF-2.6），绝不带空凭证打真实 API。
  // createKernel(...) 及之后完全不变——只换注入的 store 实例 + 启动 label（验收 6）。
  const makeMock = async (): Promise<ProductStore> => {
    const mock = new MockProductStore();
    await mock.load(); // Mock 启动需加载种子数据；真实平台无此步。
    return mock;
  };

  let store: ProductStore;
  let orderStore: OrderStore;
  let storeLabel: string;
  let log: OperationLog;
  switch (config.platform) {
    case 'shopify': {
      if (config.shopify.shop !== '' && config.shopify.accessToken !== '') {
        // v0.3.0：用 ReconcilingOperationLog 接 unknown 态对账（拦截 unknown append → 排入适配器待对账队列）。
        const reconcilingLog = new ReconcilingOperationLog(config.logFile);
        log = reconcilingLog;
        const adapter = new ShopifyAdapter({
          shop: config.shopify.shop,
          accessToken: config.shopify.accessToken,
          apiVersion: config.shopify.apiVersion,
          timeoutMs: config.shopify.timeoutMs,
          writeTimeoutMs: config.shopify.writeTimeoutMs,
          retry: config.shopify.retry,
          // v0.2.2 只读批量限流 / 分页（只施只读，写防护不受影响，不变量 1）。
          rateLimit: config.shopify.rateLimit,
          pagination: config.shopify.pagination,
          // 脱敏进度：只透出页码 / 退避 / 续期 / 对账态——绝不带 cursor / cost / token（NF-4.1 / 不变量 5）。
          onProgress: (info) => ui.onNotice(progressText(info)),
          // v0.3.0 token 续期：运行期鉴权失败 → 复用 client_credentials 重取 token（只施读路径，§4.2）。
          renewToken: async () => {
            const result = await fetchShopifyToken({
              shop: config.shopify.shop,
              clientId: config.shopify.client_id,
              clientSecret: config.shopify.client_secret,
              timeoutMs: config.shopify.timeoutMs,
            });
            await setEnv('SHOPIFY_ACCESS_TOKEN', result.accessToken);
            await setEnv(
              'SHOPIFY_ACCESS_TOKEN_TIMEOUT_TIMESTAMP_MS',
              (Date.now() + result.expiresIn * 1000).toString(),
            );
            return result.accessToken; // 新 token 只进适配器内存 + env，绝不日志化（不变量 4）
          },
          // v0.3.0 对账留痕：对账收敛后 append-only 追加 reconciliation 条目（绝不发写，不变量 1）。
          appendReconcile: (info) => reconcilingLog.appendReconcile(info),
        });
        reconcilingLog.attachAdapter(adapter); // 接线：unknown append → 排入该适配器待对账队列
        store = adapter;
        // v0.3.2 订单线：凭证齐全用真实订单适配器（共用同一店铺凭证 / API 版本）。
        // 读走真实 query（游标分页 + cost 限流），履约走真实 mutation（不变量 6，写不重试）。
        orderStore = new ShopifyOrderAdapter({
          shop: config.shopify.shop,
          accessToken: config.shopify.accessToken,
          apiVersion: config.shopify.apiVersion,
          timeoutMs: config.shopify.timeoutMs,
          writeTimeoutMs: config.shopify.writeTimeoutMs,
          retry: config.shopify.retry,
          // 只读列表限流 / 分页（订单适配器只用 estimatedListPageCost / maxBackoffMs + 页大小）。
          rateLimit: {
            estimatedListPageCost: config.shopify.rateLimit.estimatedListPageCost,
            maxBackoffMs: config.shopify.rateLimit.maxBackoffMs,
          },
          pagination: { defaultPageSize: config.order.defaultPageSize },
          // 脱敏进度：只透出页码 / 退避 / 续期（绝不带 cursor / cost / token，NF-4.1 / 不变量 5）。
          onProgress: (info) => ui.onNotice(orderProgressText(info)),
          // v0.4.1 订单线 token 续期：运行期鉴权失败 → 复用同一 client_credentials 重取 token
          // （只施读路径，§4.4）。与商品线同源注入，各自持有独立的内存 accessToken 副本。
          renewToken: async () => {
            const result = await fetchShopifyToken({
              shop: config.shopify.shop,
              clientId: config.shopify.client_id,
              clientSecret: config.shopify.client_secret,
              timeoutMs: config.shopify.timeoutMs,
            });
            await setEnv('SHOPIFY_ACCESS_TOKEN', result.accessToken);
            await setEnv(
              'SHOPIFY_ACCESS_TOKEN_TIMEOUT_TIMESTAMP_MS',
              (Date.now() + result.expiresIn * 1000).toString(),
            );
            process.env.SHOPIFY_ACCESS_TOKEN = result.accessToken; // 同步进程内 env（对齐 §4.3 缺陷3精神）
            return result.accessToken; // 新 token 只进适配器内存 + env，绝不日志化（不变量 4）
          },
        });
        storeLabel = 'real(shopify)';
      } else {
        store = await makeMock();
        orderStore = new MockOrderStore(); // 凭证缺失同商品线安全回退（NF-2.6 / 验收 7）
        log = new OperationLog(config.logFile);
        storeLabel = 'mock(shopify creds missing)'; // 凭证缺失安全回退（NF-2.6 / 验收 7）
      }
      break;
    }
    default: {
      store = await makeMock();
      orderStore = new MockOrderStore();
      log = new OperationLog(config.logFile);
      storeLabel = 'mock';
    }
  }
  // 启动日志：便于运维确认走哪条路——绝不打印凭证 / token（不变量 4）。
  console.error(`Platform store: ${storeLabel}`);

  const sessionStore = new JsonlSessionStore(config.session.sessionFile);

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
      registry: buildRegistry(config.workflow.responsePriceDropCapPct),
      // v0.3.2 领域无关薄接缝：执行层依赖包。商品线 / 订单线各为选中的实现（真实 / Mock），
      // 由上面 switch 按 platform + 凭证齐全统一裁决（凭证缺失两条线一起回退 Mock，NF-2.6）。
      stores: { product: store, order: orderStore },
      log,
      ask: cli.ask,
      ui,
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

/**
 * 脱敏适配器进度信息 → 英文文案（v0.3.0，NF-4.1）。
 * 只透出页码 / 退避 / 续期 / 对账态——绝不带 cursor / cost / token / 原始错误码。
 */
function progressText(info: ProgressInfo): string {
  switch (info.kind) {
    case 'throttled':
      return 'Shopify rate limited, backing off…';
    case 'page_retry':
      return `Network hiccup, retrying page ${info.page}…`;
    case 'token_renew':
      return 'Renewing Shopify access token…';
    case 'reconcile':
      return `Reconciled previous write: ${info.outcome ?? 'unknown'}`;
    case 'page':
    default:
      return `Fetching products (page ${info.page})…`;
  }
}

/**
 * 脱敏订单适配器进度信息 → 英文文案（v0.3.2，NF-4.1）。
 * 只透出页码 / 退避态——绝不带 cursor / cost / token / 原始错误码（不变量 5）。
 */
function orderProgressText(info: OrderProgressInfo): string {
  switch (info.kind) {
    case 'throttled':
      return 'Shopify rate limited, backing off…';
    case 'page_retry':
      return `Network hiccup, retrying page ${info.page}…`;
    case 'token_renew':
      return 'Renewing Shopify access token…';
    case 'page':
    default:
      return `Fetching orders (page ${info.page})…`;
  }
}

main().catch((err) => {
  console.error('Startup failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
