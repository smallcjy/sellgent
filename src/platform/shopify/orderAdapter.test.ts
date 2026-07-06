import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ShopifyOrderAdapter, type ShopifyOrderAdapterOptions } from './orderAdapter.js';
import type { FetchFn } from './graphqlClient.js';
import { UnknownWriteError } from '../writeOutcome.js';
import type { Clock } from './costThrottle.js';
import { PartialFetchError } from './errors.js';

/**
 * ShopifyOrderAdapter 单测（v0.3.2 CP4）：注入 stub fetch，无真实网络。
 * 覆盖：getOrder / listOrders 解析、过滤下推、履约 executed / userErrors→failed / 幂等拒绝、
 * 履约超时 → UnknownWriteError（至多一次）、分页中途失败 → PartialFetchError、isReversible。
 */

const TOKEN = 'shpat_super_secret_token';
const fakeClock: Clock = { now: () => 0, sleep: async () => {} };

function makeOpts(fetchFn: FetchFn, over: Partial<ShopifyOrderAdapterOptions> = {}): ShopifyOrderAdapterOptions {
  return {
    shop: 'demo.myshopify.com',
    accessToken: TOKEN,
    apiVersion: '2026-04',
    timeoutMs: 1000,
    writeTimeoutMs: 1000,
    retry: { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 5 },
    fetchFn,
    rateLimit: { estimatedListPageCost: 50, maxBackoffMs: 1000 },
    pagination: { defaultPageSize: 50 },
    clock: fakeClock,
    ...over,
  };
}

/** 录每次调用的 stub fetch；按顺序返回 responses（末项重复）。 */
function recordingFetch(
  responses: Array<{ status: number; body: string } | (() => never)>,
): { fetchFn: FetchFn; calls: Array<{ url: string; body: string }> } {
  const calls: Array<{ url: string; body: string }> = [];
  let i = 0;
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: String(init.body ?? '') });
    const r = responses[Math.min(i, responses.length - 1)];
    i++;
    if (typeof r === 'function') return r();
    return { status: r.status, text: async () => r.body } as Response;
  }) as unknown as FetchFn;
  return { fetchFn, calls };
}

/** 一个 order 节点（单订单 query / 列表页共用形态）。 */
function orderNode(opts: {
  id?: string;
  name?: string;
  status?: string;
  cancelledAt?: string | null;
  foStatus?: string; // fulfillmentOrder 单元状态
  foId?: string;
} = {}): any {
  return {
    id: `gid://shopify/Order/${opts.id ?? '1'}`,
    name: opts.name ?? '#1001',
    createdAt: '2026-06-30T10:00:00Z',
    displayFulfillmentStatus: opts.status ?? 'UNFULFILLED',
    cancelledAt: opts.cancelledAt ?? null,
    totalPriceSet: { shopMoney: { amount: '99.00', currencyCode: 'USD' } },
    lineItems: { nodes: [{ id: 'gid://shopify/LineItem/501', title: 'Tee', quantity: 2, sku: 'SKU-A' }] },
    fulfillmentOrders: {
      nodes: [{ id: `gid://shopify/FulfillmentOrder/${opts.foId ?? '701'}`, status: opts.foStatus ?? 'OPEN' }],
    },
  };
}

/** 单订单 query 响应。 */
function orderResponse(node: any = orderNode()): string {
  return JSON.stringify({ data: { order: node } });
}

/** 列表页响应（orders.nodes + pageInfo）。 */
function ordersPage(opts: { nodes?: any[]; hasNextPage?: boolean; endCursor?: string | null } = {}): string {
  return JSON.stringify({
    data: {
      orders: {
        nodes: opts.nodes ?? [orderNode()],
        pageInfo: { hasNextPage: opts.hasNextPage ?? false, endCursor: opts.endCursor ?? null },
      },
    },
  });
}

const FULFILL_OK = JSON.stringify({
  data: { fulfillmentCreate: { fulfillment: { id: 'gid://shopify/Fulfillment/9', status: 'SUCCESS' }, userErrors: [] } },
});

// ── getOrder ──────────────────────────────────────────────────────────────

test('getOrder：成功路径解析为领域 Order（id/status/lineItems/fulfillmentUnits）', async () => {
  const { fetchFn } = recordingFetch([{ status: 200, body: orderResponse() }]);
  const adapter = new ShopifyOrderAdapter(makeOpts(fetchFn));
  const o = (await adapter.getOrder('1'))!;
  assert.equal(o.id, '1'); // 朴素 id，不暴露 GID（不变量 5）
  assert.equal(o.name, '#1001');
  assert.equal(o.status, 'unfulfilled'); // 抽象枚举
  assert.equal(o.total.amount, '99.00');
  assert.equal(o.lineItems.length, 1);
  assert.equal(o.lineItems[0].id, '501');
  assert.equal(o.lineItems[0].sku, 'SKU-A');
  assert.equal(o.fulfillmentUnits?.length, 1);
  assert.equal(o.fulfillmentUnits?.[0].id, '701');
});

test('getOrder：空 order → null（安全态，NF-2.4）', async () => {
  const { fetchFn } = recordingFetch([{ status: 200, body: JSON.stringify({ data: { order: null } }) }]);
  const adapter = new ShopifyOrderAdapter(makeOpts(fetchFn));
  assert.equal(await adapter.getOrder('X'), null);
});

test('getOrder：token 入头不入 body（NF-3.1）', async () => {
  const { fetchFn, calls } = recordingFetch([{ status: 200, body: orderResponse() }]);
  const adapter = new ShopifyOrderAdapter(makeOpts(fetchFn));
  await adapter.getOrder('1');
  assert.ok(!calls[0].body.includes(TOKEN));
});

// ── listOrders ──────────────────────────────────────────────────────────────

test('listOrders：游标分页拉全量，不丢页 / 不重复', async () => {
  const { fetchFn, calls } = recordingFetch([
    { status: 200, body: ordersPage({ nodes: [orderNode({ id: '1' }), orderNode({ id: '2' })], hasNextPage: true, endCursor: 'c1' }) },
    { status: 200, body: ordersPage({ nodes: [orderNode({ id: '3' })], hasNextPage: false }) },
  ]);
  const adapter = new ShopifyOrderAdapter(makeOpts(fetchFn));
  const all = await adapter.listOrders();
  assert.deepEqual(all.map((o) => o.id), ['1', '2', '3']);
  assert.ok(calls[1].body.includes('"after":"c1"'));
});

test('listOrders：状态过滤下推平台（query 变量含小写 token fulfillment_status:unshipped）', async () => {
  const { fetchFn, calls } = recordingFetch([{ status: 200, body: ordersPage({ hasNextPage: false }) }]);
  const adapter = new ShopifyOrderAdapter(makeOpts(fetchFn));
  await adapter.listOrders({ status: 'unfulfilled' });
  assert.ok(calls[0].body.includes('fulfillment_status:unshipped'));
});

test('listOrders：limit 截断为领域上界', async () => {
  const { fetchFn } = recordingFetch([
    { status: 200, body: ordersPage({ nodes: [orderNode({ id: '1' }), orderNode({ id: '2' }), orderNode({ id: '3' })], hasNextPage: false }) },
  ]);
  const adapter = new ShopifyOrderAdapter(makeOpts(fetchFn));
  const all = await adapter.listOrders({ limit: 2 });
  assert.deepEqual(all.map((o) => o.id), ['1', '2']);
});

test('listOrders：某页持续网络失败 → 抛 PartialFetchError（不静默半量，不变量 7）', async () => {
  let page = 0;
  const fetchFn = (async () => {
    page++;
    if (page === 1) return { status: 200, text: async () => ordersPage({ hasNextPage: true, endCursor: 'c1' }) } as Response;
    throw new TypeError('network down');
  }) as unknown as FetchFn;
  const adapter = new ShopifyOrderAdapter(makeOpts(fetchFn, { maxPageNetworkRetries: 2 }));
  await assert.rejects(() => adapter.listOrders(), (e: Error) => e instanceof PartialFetchError);
});

// ── fulfillOrder ──────────────────────────────────────────────────────────────

test('fulfillOrder：成功 → executed（回读返回 fulfilled）', async () => {
  const { fetchFn, calls } = recordingFetch([
    { status: 200, body: orderResponse(orderNode({ foStatus: 'OPEN' })) }, // requireOrder
    { status: 200, body: FULFILL_OK }, // mutation
    { status: 200, body: orderResponse(orderNode({ status: 'FULFILLED', foStatus: 'CLOSED' })) }, // 回读 after
  ]);
  const adapter = new ShopifyOrderAdapter(makeOpts(fetchFn));
  const o = await adapter.fulfillOrder('1');
  assert.equal(o.status, 'fulfilled');
  assert.equal(calls.length, 3);
  // mutation 携目标 fulfillmentOrder GID。
  assert.ok(calls[1].body.includes('gid://shopify/FulfillmentOrder/701'));
});

test('fulfillOrder：userErrors 非空 → failed（普通 Error，非 Unknown）', async () => {
  const reject = JSON.stringify({
    data: { fulfillmentCreate: { fulfillment: null, userErrors: [{ field: ['id'], message: 'Cannot fulfill' }] } },
  });
  const { fetchFn } = recordingFetch([
    { status: 200, body: orderResponse() }, // requireOrder
    { status: 200, body: reject }, // mutation 业务拒绝
  ]);
  const adapter = new ShopifyOrderAdapter(makeOpts(fetchFn));
  await assert.rejects(
    () => adapter.fulfillOrder('1'),
    (e: Error) => !(e instanceof UnknownWriteError) && /Cannot fulfill/.test(e.message),
  );
});

test('fulfillOrder：已履约单元 → 幂等拒绝 failed（不发 mutation，不变量 6）', async () => {
  const { fetchFn, calls } = recordingFetch([
    { status: 200, body: orderResponse(orderNode({ status: 'FULFILLED', foStatus: 'CLOSED' })) }, // requireOrder：单元已 fulfilled
  ]);
  const adapter = new ShopifyOrderAdapter(makeOpts(fetchFn));
  await assert.rejects(
    () => adapter.fulfillOrder('1'),
    (e: Error) => !(e instanceof UnknownWriteError) && /already fulfilled/.test(e.message),
  );
  assert.equal(calls.length, 1); // 只读了一次，绝不发 mutation
});

test('fulfillOrder：找不到履约单元 → failed', async () => {
  const node = orderNode();
  node.fulfillmentOrders = { nodes: [] }; // 无可履约单元
  const { fetchFn } = recordingFetch([{ status: 200, body: orderResponse(node) }]);
  const adapter = new ShopifyOrderAdapter(makeOpts(fetchFn));
  await assert.rejects(() => adapter.fulfillOrder('1'), /No fulfillment unit found/);
});

test('fulfillOrder：超时 → UnknownWriteError 且 mutation 至多发一次（不变量 6）', async () => {
  let mutationCalls = 0;
  const fetchFn = (async (_url: string, init: RequestInit) => {
    const body = String(init.body ?? '');
    if (body.includes('fulfillmentCreate')) {
      mutationCalls++;
      throw new DOMException('timed out', 'AbortError'); // 写超时
    }
    return { status: 200, text: async () => orderResponse() } as Response; // requireOrder 正常
  }) as unknown as FetchFn;
  const adapter = new ShopifyOrderAdapter(makeOpts(fetchFn));
  await assert.rejects(() => adapter.fulfillOrder('1'), (e: Error) => e instanceof UnknownWriteError);
  assert.equal(mutationCalls, 1); // 绝不自动重发
});

test('fulfillOrder：指定 unitId 定位对应单元', async () => {
  const node = orderNode();
  node.fulfillmentOrders = {
    nodes: [
      { id: 'gid://shopify/FulfillmentOrder/701', status: 'OPEN' },
      { id: 'gid://shopify/FulfillmentOrder/702', status: 'OPEN' },
    ],
  };
  const { fetchFn, calls } = recordingFetch([
    { status: 200, body: orderResponse(node) },
    { status: 200, body: FULFILL_OK },
    { status: 200, body: orderResponse(orderNode({ status: 'FULFILLED' })) },
  ]);
  const adapter = new ShopifyOrderAdapter(makeOpts(fetchFn));
  await adapter.fulfillOrder('1', '702');
  assert.ok(calls[1].body.includes('gid://shopify/FulfillmentOrder/702'));
});

// ── isReversible / reset ──────────────────────────────────────────────────────

test('isReversible：fulfill_order → false（履约不可逆，不变量 1）', () => {
  const { fetchFn } = recordingFetch([{ status: 200, body: orderResponse() }]);
  const adapter = new ShopifyOrderAdapter(makeOpts(fetchFn));
  assert.equal(adapter.isReversible({ toolCall: { name: 'fulfill_order', args: {} } } as any), false);
});

test('isReversible：其他订单写 → true（默认可逆）', () => {
  const { fetchFn } = recordingFetch([{ status: 200, body: orderResponse() }]);
  const adapter = new ShopifyOrderAdapter(makeOpts(fetchFn));
  assert.equal(adapter.isReversible({ toolCall: { name: 'add_order_note', args: {} } } as any), true);
});

test('reset：抛错（不重置真实 dev store）', async () => {
  const { fetchFn } = recordingFetch([{ status: 200, body: orderResponse() }]);
  const adapter = new ShopifyOrderAdapter(makeOpts(fetchFn));
  await assert.rejects(() => adapter.reset());
});

test('token 不泄露：错误 message 不含 token（NF-3.1）', async () => {
  const body = JSON.stringify({ errors: [{ message: `auth failed for ${TOKEN}`, extensions: { code: 'ACCESS_DENIED' } }] });
  const { fetchFn } = recordingFetch([{ status: 200, body }]);
  const adapter = new ShopifyOrderAdapter(makeOpts(fetchFn, { retry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 5 } }));
  await assert.rejects(() => adapter.getOrder('1'), (e: Error) => !e.message.includes(TOKEN));
});

// ── v0.4.1 token 续期补齐（§4.4 / NF-1.1~1.3，对齐 adapter.test.ts:467-527 商品线形态）──────

const ACCESS_DENIED_BODY = JSON.stringify({
  errors: [{ message: 'access denied', extensions: { code: 'ACCESS_DENIED' } }],
});

test('V-11：读鉴权失败 → 续期一次 → 用新 token 重试 getOrder 成功（NF-1.3）', async () => {
  const { fetchFn, calls } = recordingFetch([
    { status: 200, body: ACCESS_DENIED_BODY }, // 第 1 次读：旧 token 鉴权失败
    { status: 200, body: orderResponse() }, // 续期后重试成功
  ]);
  let renewCalls = 0;
  const adapter = new ShopifyOrderAdapter(
    makeOpts(fetchFn, {
      renewToken: async () => {
        renewCalls++;
        return 'shpat_new_token';
      },
    }),
  );
  const o = await adapter.getOrder('1');
  assert.equal(o?.id, '1');
  assert.equal(renewCalls, 1); // 单次调用只续期一次（不变量 3）
  assert.equal(calls.length, 2); // 鉴权失败 1 次 + 续期后重试 1 次
});

test('续期本身失败 → 透传鉴权错（归 failed），不死循环（NF-1.3）', async () => {
  const { fetchFn, calls } = recordingFetch([{ status: 200, body: ACCESS_DENIED_BODY }]);
  const adapter = new ShopifyOrderAdapter(
    makeOpts(fetchFn, {
      retry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 5 }, // 不退避重试，干净观察续期
      renewToken: async () => {
        throw new Error('renew failed');
      },
    }),
  );
  await assert.rejects(() => adapter.getOrder('1'), (e: Error) => /auth failed/i.test(e.message));
  assert.equal(calls.length, 1); // 续期失败立即归 failed，不再重试本次读
});

test('无 renewToken 注入 → 鉴权失败直接归 failed（向后兼容草拟行为）', async () => {
  const { fetchFn } = recordingFetch([{ status: 200, body: ACCESS_DENIED_BODY }]);
  const adapter = new ShopifyOrderAdapter(
    makeOpts(fetchFn, { retry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 5 } }),
  );
  await assert.rejects(() => adapter.getOrder('1'), (e: Error) => /auth failed/i.test(e.message));
});

test('V-12：fulfillOrder 鉴权失败【不】续期重发（不变量 1/2，NF-1.1 / NF-1.2）', async () => {
  let renewCalls = 0;
  const { fetchFn, calls } = recordingFetch([
    { status: 200, body: orderResponse() }, // requireOrder 正常
    { status: 200, body: ACCESS_DENIED_BODY }, // mutation 鉴权失败 → failed
  ]);
  const adapter = new ShopifyOrderAdapter(
    makeOpts(fetchFn, { renewToken: async () => { renewCalls++; return 'new'; } }),
  );
  await assert.rejects(
    () => adapter.fulfillOrder('1'),
    (e: Error) => !(e instanceof UnknownWriteError) && /auth failed/i.test(e.message),
  );
  // 写路径鉴权失败归 failed，绝不续期重发（mutate 不引用 renewToken）。
  assert.equal(renewCalls, 0);
  assert.equal(calls.length, 2); // requireOrder + mutation，绝无续期后第三次写
});

test('listOrders 分页：某页鉴权失败 → 续期一次 → 用新 token 重试本页成功', async () => {
  const { fetchFn, calls } = recordingFetch([
    { status: 200, body: ACCESS_DENIED_BODY }, // 第 1 页：旧 token 鉴权失败
    { status: 200, body: ordersPage({ hasNextPage: false }) }, // 续期后重试本页成功
  ]);
  let renewCalls = 0;
  const adapter = new ShopifyOrderAdapter(
    makeOpts(fetchFn, {
      renewToken: async () => {
        renewCalls++;
        return 'shpat_new_token';
      },
    }),
  );
  const all = await adapter.listOrders();
  assert.equal(all.length, 1);
  assert.equal(renewCalls, 1);
  assert.equal(calls.length, 2);
});
