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

/** Entry point: load config, build the store implementations, wire up createKernel, hand off to the CLI. */
async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
    await checkConfig(config);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  // Build the CLI/UI channel first: store construction (e.g. Shopify pagination progress
  // callbacks) shares this same UI with the kernel.
  const cli = new Cli(config.ctrlCExitWindowMs, config.session.inputHistoryFile);
  const ui = cli.buildUI();

  // Pick the store implementation based on config.platform.
  const makeMock = async (): Promise<ProductStore> => {
    const mock = new MockProductStore();
    await mock.load(); // Mock needs seed data loaded on startup; real platforms don't.
    return mock;
  };

  let store: ProductStore;
  let orderStore: OrderStore;
  let storeLabel: string;
  let log: OperationLog;
  switch (config.platform) {
    case 'shopify': {
      if (config.shopify.shop !== '' && config.shopify.accessToken !== '') {
        // ReconcilingOperationLog intercepts "unknown outcome" appends and queues them on the
        // adapter for later reconciliation instead of just logging them as-is.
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
          // Progress info is scrubbed before it reaches the UI: only page/backoff/renewal/reconcile
          // state, never cursor/cost/token.
          onProgress: (info) => ui.onNotice(progressText(info)),
          // On auth failure at runtime, re-fetch a token via client_credentials.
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
          // Once a reconciliation settles, append it to the log (append-only).
          appendReconcile: (info) => reconcilingLog.appendReconcile(info),
        });
        reconcilingLog.attachAdapter(adapter); // wire it up: unknown-outcome appends queue on this adapter for reconciliation
        store = adapter;
        // Credentials present, so use the real order adapter: reads go through the real
        // query (cursor pagination + cost throttling), fulfillment through the real mutation.
        orderStore = new ShopifyOrderAdapter({
          shop: config.shopify.shop,
          accessToken: config.shopify.accessToken,
          apiVersion: config.shopify.apiVersion,
          timeoutMs: config.shopify.timeoutMs,
          writeTimeoutMs: config.shopify.writeTimeoutMs,
          retry: config.shopify.retry,
          // Order adapter only needs the read-side throttle fields (page cost estimate + backoff cap) plus a page size.
          rateLimit: {
            estimatedListPageCost: config.shopify.rateLimit.estimatedListPageCost,
            maxBackoffMs: config.shopify.rateLimit.maxBackoffMs,
          },
          pagination: { defaultPageSize: config.order.defaultPageSize },
          onProgress: (info) => ui.onNotice(orderProgressText(info)),
          // Token renewal for the order line: on auth failure, refetch via the same
          // client_credentials flow. Injected from the same source as the product line, but each
          // keeps its own in-memory accessToken copy.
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
            return result.accessToken; // new token only goes into adapter memory + env, never logged
          },
        });
        storeLabel = 'real(shopify)';
      } else {
        store = await makeMock();
        orderStore = new MockOrderStore(); // no credentials, so fall back to mock same as the product line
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
  // Log which store we're running against, for ops visibility — never log credentials/tokens.
  console.error(`Platform store: ${storeLabel}`);

  const sessionStore = new JsonlSessionStore(config.session.sessionFile);

  // Start of this process's "undo session": how many executed writes already exist in the audit log at startup.
  const sessionStartIndex = (await log.executedWrites()).length;

  // Pick the policy instance from config; Agent and RollbackService share the same
  // policy + thresholds so rollback writes get graded the same way as forward writes.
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

  // Single assembly point: all the scattered `new`s funnel through createKernel.
  const kernel = createKernel(
    {
      llm: new OpenAiClient({ ...config.llm, retry: config.retry }),
      registry: buildRegistry(config.workflow.responsePriceDropCapPct),
      // Domain-agnostic seam: the execution-layer dependency bundle. Product/order lines each use
      // whichever implementation was picked above (real or mock — missing credentials fall back
      // to mock for both lines together).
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

  await cli.start(kernel); // CLI only holds the kernel now, not Agent/RollbackService/store directly
}

/**
 * Turns adapter progress info into a scrubbed English message for the UI.
 * Only surfaces page/backoff/renewal/reconcile state — never cursor/cost/token/raw error codes.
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
 * Turns order adapter progress info into a scrubbed English message for the UI.
 * Only surfaces page/backoff state — never cursor/cost/token/raw error codes.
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
