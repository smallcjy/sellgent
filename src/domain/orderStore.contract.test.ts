import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { OrderStore } from './orderStore.js';
import { ShopifyOrderAdapter, type ShopifyOrderAdapterOptions } from '../platform/shopify/orderAdapter.js';
import type { FetchFn } from '../platform/shopify/graphqlClient.js';
import { UnknownWriteError } from '../platform/writeOutcome.js';
import type { Clock } from '../platform/shopify/costThrottle.js';

/**
 * OrderStore 契约测 —— 证明 ProductStore 范式泛化到异构订单域（临时：只测 Shopify 实现）。
 *
 * 注：Mock 实现已删除（方案 A 第一阶段）。v0.6.1 实现 AliExpress 浏览器适配器后，
 * 将恢复双实现交叉验证（Shopify vs AliExpress），证明订单契约六维度无平台渗漏。
 *
 * 不连真实网络（stub fetch）；不需要任何凭证（CI 全绿）。
 */

const fakeClock: Clock = { now: () => 0, sleep: async () => {} };

// ── Shopify stub 构件（复用 orderAdapter.test.ts 的 fixture-node 形态，不重造）────────────

/** 一个 order 节点（单订单 query / 列表页共用形态；与 orderAdapter.test.ts 对齐）。 */
function orderNode(opts: { id?: string; name?: string; status?: string; foStatus?: string; foId?: string } = {}): any {
  return {
    id: `gid://shopify/Order/${opts.id ?? '1'}`,
    name: opts.name ?? '#1001',
    createdAt: '2026-06-30T10:00:00Z',
    displayFulfillmentStatus: opts.status ?? 'UNFULFILLED',
    cancelledAt: null,
    totalPriceSet: { shopMoney: { amount: '99.00', currencyCode: 'USD' } },
    lineItems: { nodes: [{ id: 'gid://shopify/LineItem/501', title: 'Tee', quantity: 2, sku: 'SKU-A' }] },
    fulfillmentOrders: {
      nodes: [{ id: `gid://shopify/FulfillmentOrder/${opts.foId ?? '701'}`, status: opts.foStatus ?? 'OPEN' }],
    },
  };
}

function orderResponse(node: any = orderNode()): string {
  return JSON.stringify({ data: { order: node } });
}

function ordersPage(nodes: any[] = [orderNode()]): string {
  return JSON.stringify({
    data: { orders: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } },
  });
}

const FULFILL_OK = JSON.stringify({
  data: { fulfillmentCreate: { fulfillment: { id: 'gid://shopify/Fulfillment/9', status: 'SUCCESS' }, userErrors: [] } },
});

/**
 * 脚本化 stub fetch：按请求 body 关键字返回对应响应（单订单 query / 列表 query / 履约 mutation）。
 * state.fulfilled 让回读 after 反映「写后值」（满足契约「返回更新后 Order」）。
 * state.missing → 单订单 query 返回 order:null（未命中安全态）。
 */
function scriptedFetch(state: { fulfilled?: boolean; missing?: boolean } = {}): FetchFn {
  return (async (_url: string, init: RequestInit) => {
    const body = String(init.body ?? '');
    if (body.includes('fulfillmentCreate')) {
      state.fulfilled = true; // 写生效：后续回读转 fulfilled
      return { status: 200, text: async () => FULFILL_OK } as Response;
    }
    if (body.includes('orders(first'))
      return { status: 200, text: async () => ordersPage() } as Response;
    // 单订单 query：缺失 → order:null；否则据写后态返回。
    if (state.missing)
      return { status: 200, text: async () => JSON.stringify({ data: { order: null } }) } as Response;
    const node = state.fulfilled
      ? orderNode({ status: 'FULFILLED', foStatus: 'CLOSED' })
      : orderNode({ status: 'UNFULFILLED', foStatus: 'OPEN' });
    return { status: 200, text: async () => orderResponse(node) } as Response;
  }) as unknown as FetchFn;
}

function shopifyOpts(fetchFn: FetchFn, over: Partial<ShopifyOrderAdapterOptions> = {}): ShopifyOrderAdapterOptions {
  return {
    shop: 'demo.myshopify.com',
    accessToken: 'shpat_test', // 注入假值，非真凭证
    apiVersion: '2026-04',
    timeoutMs: 1000,
    writeTimeoutMs: 1000,
    retry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 5 },
    fetchFn,
    rateLimit: { estimatedListPageCost: 50, maxBackoffMs: 100 },
    pagination: { defaultPageSize: 50 },
    clock: fakeClock,
    ...over,
  };
}

// 维度 1：方法集齐全（结构性——必备方法都是 function）。
test('[shopify] 维度1 方法集：listOrders/getOrder/fulfillOrder/reset 均存在', async () => {
  const store: OrderStore = new ShopifyOrderAdapter(shopifyOpts(scriptedFetch()));
  for (const m of ['listOrders', 'getOrder', 'fulfillOrder', 'reset'] as const) {
    assert.equal(typeof (store as any)[m], 'function', `${m} 应为方法`);
  }
});

// 维度 2/3：get 语义——命中返回领域 Order 形状、未命中返回 null（不抛，安全态）。
test('[shopify] 维度2/3 getOrder：命中返回 Order 形状、未命中返回 null', async () => {
  const present = new ShopifyOrderAdapter(shopifyOpts(scriptedFetch()));
  const o = await present.getOrder('1');
  assert.ok(o && typeof o.id === 'string' && typeof o.name === 'string' && typeof o.status === 'string');
  assert.ok(!o!.id.startsWith('gid://'), '对外 id 应为朴素 id，不暴露 GID（不变量 5）');
  const absent = new ShopifyOrderAdapter(shopifyOpts(scriptedFetch({ missing: true })));
  assert.equal(await absent.getOrder('1'), null);
});

// list 契约：签名无平台字段（无 cursor / cost / pageSize），返回 Order[]。
test('[shopify] 维度2 list：listOrders 游标分页拉全量（对外用朴素 id）', async () => {
  const store = new ShopifyOrderAdapter(shopifyOpts(scriptedFetch()));
  const all = await store.listOrders();
  assert.ok(Array.isArray(all) && all.length === 1);
  assert.equal(all[0].id, '1'); // 朴素 id，不暴露 GID
});

// 维度 4：错误语义（failed）——履约已履约 / 缺失单元 → 抛 Error（业务拒绝，不静默成功）。
test('[shopify] 维度4 错误语义：fulfillOrder userErrors → 抛 Error（业务拒绝 failed，非 Unknown）', async () => {
  const reject = JSON.stringify({
    data: { fulfillmentCreate: { fulfillment: null, userErrors: [{ field: ['id'], message: 'Cannot fulfill' }] } },
  });
  const fetchFn = (async (_url: string, init: RequestInit) => {
    const body = String(init.body ?? '');
    if (body.includes('fulfillmentCreate')) return { status: 200, text: async () => reject } as Response;
    return { status: 200, text: async () => orderResponse() } as Response;
  }) as unknown as FetchFn;
  const store = new ShopifyOrderAdapter(shopifyOpts(fetchFn));
  await assert.rejects(
    () => store.fulfillOrder('1'),
    (e: unknown) => e instanceof Error && !(e instanceof UnknownWriteError),
  );
});

// 维度 5：三态（executed）——成功履约返回更新后 Order（status fulfilled/partial）。
test('[shopify] 维度5 三态：fulfillOrder 成功 → 返回更新后 Order（回读 after）', async () => {
  const store = new ShopifyOrderAdapter(shopifyOpts(scriptedFetch())); // 写后 state.fulfilled=true，回读转 fulfilled
  const o = await store.fulfillOrder('1');
  assert.equal(o.status, 'fulfilled');
});

// 维度 5（unknown 态）：履约超时 → UnknownWriteError（unknown 态）。
test('[shopify] 维度5 三态：履约超时 → UnknownWriteError（unknown 态）', async () => {
  const fetchFn = (async (_url: string, init: RequestInit) => {
    const body = String(init.body ?? '');
    if (body.includes('fulfillmentCreate')) throw new DOMException('timeout', 'AbortError');
    return { status: 200, text: async () => orderResponse() } as Response;
  }) as unknown as FetchFn;
  const store = new ShopifyOrderAdapter(shopifyOpts(fetchFn));
  await assert.rejects(() => store.fulfillOrder('1'), (e: unknown) => e instanceof UnknownWriteError);
});

// 维度 6：可逆性语义——isReversible 对 fulfill_order 恒 false（履约不可逆）。
test('[shopify] 维度6 可逆性：isReversible(fulfill_order) === false（履约不可逆，不变量 1）', async () => {
  const store: OrderStore = new ShopifyOrderAdapter(shopifyOpts(scriptedFetch()));
  assert.ok(store.isReversible, 'isReversible 应实现');
  assert.equal(store.isReversible!({ toolCall: { name: 'fulfill_order', args: {} } } as any), false);
  // 其余订单写默认可逆（返回 boolean）。
  assert.equal(store.isReversible!({ toolCall: { name: 'add_order_note', args: {} } } as any), true);
});

test('[shopify] 范式：reset 拒绝（不重置真实 dev store）', async () => {
  const store = new ShopifyOrderAdapter(shopifyOpts(scriptedFetch()));
  await assert.rejects(() => store.reset());
});

// 零平台渗漏：领域 Order 不含任何平台符号（无 gid:// / displayFulfillmentStatus / FulfillmentOrder）。
test('[shopify] 零渗漏：领域 Order 无平台符号（gid:// / 平台枚举名不出现）', async () => {
  const store: OrderStore = new ShopifyOrderAdapter(shopifyOpts(scriptedFetch()));
  const o = await store.getOrder('1');
  const json = JSON.stringify(o);
  assert.ok(!json.includes('gid://'), 'Order 不应含 GID');
  assert.ok(!json.includes('displayFulfillmentStatus'), 'Order 不应含平台字段名');
  assert.ok(!json.includes('FulfillmentOrder'), 'Order 不应含平台类型名');
  // 抽象枚举而非平台大写枚举。
  assert.ok(['unfulfilled', 'partial', 'fulfilled', 'on_hold', 'cancelled'].includes(o!.status));
});
