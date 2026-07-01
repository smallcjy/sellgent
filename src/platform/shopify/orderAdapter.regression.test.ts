import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { ShopifyOrderAdapter, type ShopifyOrderAdapterOptions } from './orderAdapter.js';
import type { FetchFn } from './graphqlClient.js';
import { PartialFetchError } from './errors.js';
import type { Clock } from './costThrottle.js';
import { RollbackService } from '../../agent/rollback.js';
import { OperationLog, type OperationLogEntry } from '../../logging/operationLog.js';
import { makeDefaultPolicy } from '../../agent/policy.js';
import type { RiskThresholds } from '../../agent/gate.js';
import { MockProductStore } from '../../mock/mockProductStore.js';
import type { AgentUI } from '../../agent/loop.js';

/**
 * 订单 / 履约回归基线（v0.3.2 CP12，§3 R-O01~R-O04 / 验收 V-17）。
 *
 * 用提交在仓库里的 fixture（`__fixtures__/orders.json`，GID 固定占位，订单 body 天然不含 token）
 * 经 stub fetch 注入 ShopifyOrderAdapter，覆盖履约全链路 / 履约不可逆回滚拒绝 / 列表过滤下推 /
 * 分页中途失败四个场景。无任何凭证、无真实网络 → CI 全绿。
 *
 * 与 orderAdapter.test.ts 的区别：那份用内联桩字面量覆盖 CP4 单元行为矩阵；这份只消费落盘 fixture
 * 文件，是「回归基线」——fixture 内容变化即测试失败，逼着改动被显式审阅（同商品线 regression.test.ts）。
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(__dirname, '__fixtures__', 'orders.json');

const fakeClock: Clock = { now: () => 0, sleep: async () => {} };
const TOKEN = 'shpat_super_secret_token';

let fixtures: Record<string, unknown>;
async function loadFixtures(): Promise<Record<string, unknown>> {
  if (!fixtures) fixtures = JSON.parse(await readFile(FIXTURES, 'utf-8'));
  return fixtures;
}

/** 取一个 fixture 的 body 字符串（按 key）。 */
async function fx(key: string): Promise<string> {
  const all = await loadFixtures();
  assert.ok(key in all, `fixture ${key} 不存在`);
  return JSON.stringify(all[key]);
}

function opts(fetchFn: FetchFn, over: Partial<ShopifyOrderAdapterOptions> = {}): ShopifyOrderAdapterOptions {
  return {
    shop: 'demo.myshopify.com',
    accessToken: TOKEN,
    apiVersion: '2026-04',
    timeoutMs: 1000,
    writeTimeoutMs: 1000,
    retry: { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 5 },
    fetchFn,
    rateLimit: { estimatedListPageCost: 50, maxBackoffMs: 100 },
    pagination: { defaultPageSize: 50 },
    clock: fakeClock,
    ...over,
  };
}

/** 按序回放 body（末项重复）；记录调用。 */
function replay(bodies: string[]): { fetchFn: FetchFn; calls: Array<{ body: string }> } {
  const calls: Array<{ body: string }> = [];
  let i = 0;
  const fetchFn = (async (_url: string, init: RequestInit) => {
    calls.push({ body: String(init.body ?? '') });
    const body = bodies[Math.min(i, bodies.length - 1)];
    i++;
    return { status: 200, text: async () => body } as Response;
  }) as unknown as FetchFn;
  return { fetchFn, calls };
}

// ── R-O01：全链路 —— 未履约订单 → fulfillOrder → executed → 回读 fulfilled ──────────

test('R-O01 履约全链路：未履约订单经 fixture → fulfillOrder → executed，回读 Order.status=fulfilled', async () => {
  const { fetchFn, calls } = replay([
    await fx('order_unfulfilled'), // 1) getOrder 独立查一次（先核实起点态）
    await fx('order_unfulfilled'), // 2) fulfillOrder 内部 requireOrder 再查一次
    await fx('fulfillment_created'), // 3) mutation
    await fx('order_fulfilled_after'), // 4) 回读 after
  ]);
  const adapter = new ShopifyOrderAdapter(opts(fetchFn));
  const before = await adapter.getOrder('5001');
  assert.equal(before!.status, 'unfulfilled');
  const after = await adapter.fulfillOrder('5001');
  assert.equal(after.status, 'fulfilled');
  assert.equal(calls.length, 4); // getOrder(1) + requireOrder(1) + mutation(1) + 回读(1)
});

// ── R-O02：履约不可逆 —— 已执行 fulfill_order 审计条目回滚被拒（零 fulfillOrder / fulfillmentCancel）──

test('R-O02 履约不可逆回滚被拒：rollback 服务对已执行 fulfill_order 条目零调用 fulfillOrder，记 refused', async () => {
  // 高层集成：真实 RollbackService + 真实 ShopifyOrderAdapter（fixture 驱动），
  // 断言零平台副作用（fixture 里若被消费会推进 replay 序列并被下面的 assert.equal(calls.length, 0) 捕获）。
  const { fetchFn, calls } = replay([await fx('order_fulfilled_after')]); // 若被误调用才会被消费
  const orderStore = new ShopifyOrderAdapter(opts(fetchFn));
  const store = new MockProductStore();
  await store.load();

  const dir = await mkdtemp(join(tmpdir(), 'rborder-regr-'));
  const logPath = join(dir, 'ops.jsonl');
  const log = new OperationLog(logPath);
  const entry: OperationLogEntry = {
    timestamp: new Date().toISOString(),
    rawInstruction: 'fulfill 5001',
    toolCall: { name: 'fulfill_order', args: { orderId: '5001' } },
    before: { status: 'unfulfilled' },
    after: { status: 'fulfilled' },
    status: 'executed',
  };
  await log.append(entry);

  const noticed: string[] = [];
  const ui: AgentUI = {
    onAssistantText: () => {},
    onAssistantTextDelta: () => {},
    onToolCall: () => {},
    onToolResult: () => {},
    onRetry: () => {},
    onNotice: (t) => noticed.push(t),
  };
  const thresholds: RiskThresholds = { priceDropHighPct: 9, priceDropGatePct: 9, stockChangeHighPct: 9 };
  const svc = new RollbackService(
    {
      store,
      orderStore,
      log,
      ask: async () => 'y',
      ui,
      policy: makeDefaultPolicy(false),
      thresholds,
    },
    0,
  );

  try {
    const r = await svc.rollbackLast();
    assert.equal(r.skipped, 1);
    assert.equal(r.rolledback, 0);
    assert.equal(calls.length, 0); // 绝不发任何 GraphQL 请求（零 fulfillmentCancel，零平台副作用）
    assert.ok(noticed.some((n) => /irreversible/i.test(n)));
    const raw = await readFile(logPath, 'utf-8');
    const logs = raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const last = logs[logs.length - 1];
    assert.equal(last.status, 'refused');
    assert.deepEqual(last.before, last.after); // 零变更
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── R-O03：列表过滤下推 —— status:unfulfilled → query 变量含 fulfillment_status:unshipped ──

test('R-O03 列表过滤下推：listOrders({status:"unfulfilled"}) 的请求 query 变量含 fulfillment_status:unshipped', async () => {
  const { fetchFn, calls } = replay([await fx('orders_page_unfulfilled')]);
  const adapter = new ShopifyOrderAdapter(opts(fetchFn));
  const orders = await adapter.listOrders({ status: 'unfulfilled' });
  assert.ok(calls[0].body.includes('fulfillment_status:unshipped'));
  assert.equal(orders.length, 1);
  assert.equal(orders[0].status, 'unfulfilled');
  assert.equal(orders[0].id, '5001'); // 朴素 id，不暴露 GID
});

// ── R-O04：分页中途彻底失败 —— 绝不静默把半量当全量 ──────────────────────────────

test('R-O04 分页中途失败：首页成功 + 次页鉴权错 → 抛 PartialFetchError（不静默半量当全量）', async () => {
  const { fetchFn } = replay([await fx('orders_list_page1'), await fx('orders_list_page2_fail')]);
  const adapter = new ShopifyOrderAdapter(opts(fetchFn));
  await assert.rejects(
    () => adapter.listOrders(),
    (e: Error) => e instanceof PartialFetchError && e.fetched === 1,
  );
});

test('回归 fixture 脱敏自检：订单 fixture 文件不含任何真实 token / shpat_ 前缀', async () => {
  const raw = await readFile(FIXTURES, 'utf-8');
  assert.ok(!/shpat_/.test(raw), 'fixture 绝不含真实 access token');
  assert.ok(!/shpss_|shpca_|client_secret/i.test(raw), 'fixture 绝不含 secret');
});
