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
import { loadPricingSpecs } from './constraint/loader.js';

/** 入口: 加载 config, 构建 store 实现, createKernel, 启动 CLI. */
async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
    await checkConfig(config);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  // 构建 CLI/UI 线: store construction
  const cli = new Cli(config.ctrlCExitWindowMs, config.session.inputHistoryFile);
  const ui = cli.buildUI();

  const makeMock = async (): Promise<ProductStore> => {
    const mock = new MockProductStore();
    await mock.load();
    return mock;
  };

  let store: ProductStore;
  let orderStore: OrderStore;
  let storeLabel: string;
  let log: OperationLog;
  switch (config.platform) {
    case 'shopify': {
      if (config.shopify.shop !== '' && config.shopify.accessToken !== '') {
        const reconcilingLog = new ReconcilingOperationLog(config.logFile);
        log = reconcilingLog;
        const adapter = new ShopifyAdapter({
          shop: config.shopify.shop,
          accessToken: config.shopify.accessToken,
          apiVersion: config.shopify.apiVersion,
          timeoutMs: config.shopify.timeoutMs,
          writeTimeoutMs: config.shopify.writeTimeoutMs,
          retry: config.shopify.retry,
          rateLimit: config.shopify.rateLimit,
          pagination: config.shopify.pagination,
          onProgress: (info) => ui.onNotice(progressText(info)),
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
            return result.accessToken;
          },
          appendReconcile: (info) => reconcilingLog.appendReconcile(info),
        });
        reconcilingLog.attachAdapter(adapter); 
        store = adapter;
        orderStore = new ShopifyOrderAdapter({
          shop: config.shopify.shop,
          accessToken: config.shopify.accessToken,
          apiVersion: config.shopify.apiVersion,
          timeoutMs: config.shopify.timeoutMs,
          writeTimeoutMs: config.shopify.writeTimeoutMs,
          retry: config.shopify.retry,
          rateLimit: {
            estimatedListPageCost: config.shopify.rateLimit.estimatedListPageCost,
            maxBackoffMs: config.shopify.rateLimit.maxBackoffMs,
          },
          pagination: { defaultPageSize: config.order.defaultPageSize },
          onProgress: (info) => ui.onNotice(orderProgressText(info)),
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
            process.env.SHOPIFY_ACCESS_TOKEN = result.accessToken;
            return result.accessToken; 
          },
        });
        storeLabel = 'real(shopify)';
      } else {
        store = await makeMock();
        orderStore = new MockOrderStore(); 
        log = new OperationLog(config.logFile);
        storeLabel = 'mock(shopify creds missing)';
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
  console.error(`Platform store: ${storeLabel}`);

  const sessionStore = new JsonlSessionStore(config.session.sessionFile);

  const sessionStartIndex = (await log.executedWrites()).length;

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

  // Trace is a read-only sidecar, gated by config: enabled = MemoryTraceSink (collected
  // in-process, discardable); disabled = NoopTraceSink (same control flow, just skips the emit).
  const trace: TraceSink = config.trace.enabled
    ? new MemoryTraceSink()
    : new NoopTraceSink();

  // 声明式约束层：装配期加载定价 spec。加载失败显式呈现（反 CC 的 .catch(()=>[]) 静默），
  // 无 spec（loaded/failed 皆空）正常启动——compute_listing_price 的 byName 为空,
  // 调用未知 spec 时返回结构化错误,不影响其余工具/内核。
  const { loaded: pricingSpecs, failed: pricingSpecFailures } = await loadPricingSpecs(
    config.constraint.specDir,
  );
  pricingSpecFailures.forEach((f) =>
    ui.onNotice(`Pricing spec load failed: ${f.path} — ${f.reason}`),
  );

  const kernel = createKernel(
    {
      llm: new OpenAiClient({ ...config.llm, retry: config.retry }),
      registry: buildRegistry(config.workflow.responsePriceDropCapPct, pricingSpecs),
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

  await cli.start(kernel); 
}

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
