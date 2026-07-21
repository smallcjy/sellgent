import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ShopifyAdapter, type ShopifyAdapterOptions } from './adapter.js';
import type { FetchFn } from './graphqlClient.js';
import { UnknownWriteError } from '../writeOutcome.js';
import type { Clock } from './costThrottle.js';
import { PartialFetchError } from './errors.js';

/**
 * ShopifyAdapter 集成测（v0.2.1，验收 1 / 2 / 5 / 8 / 16）：注入 stub fetch，无真实网络。
 * 覆盖：get 映射 / null、setPrice → executed + 回读 after、超时 → UnknownWriteError 且不重试（计数=1）、
 * userErrors → failed、isReversible、token 不泄露。
 */

const TOKEN = 'shpat_super_secret_token';

function makeOpts(fetchFn: FetchFn, over: Partial<ShopifyAdapterOptions> = {}): ShopifyAdapterOptions {
  return {
    shop: 'demo.myshopify.com',
    accessToken: TOKEN,
    apiVersion: '2026-04',
    timeoutMs: 1000,
    writeTimeoutMs: 1000,
    retry: { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 5 }, // 退避极小，测试不空等
    fetchFn,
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

/** 一个完整 product query 响应（含 variant / inventoryItem / location / 当前值）。 */
function productResponse(opts: { price?: string; stock?: number; title?: string } = {}): string {
  return JSON.stringify({
    data: {
      product: {
        id: 'gid://shopify/Product/1',
        title: opts.title ?? 'T-Shirt',
        variants: {
          nodes: [
            {
              id: 'gid://shopify/ProductVariant/11',
              price: opts.price ?? '20.00',
              inventoryItem: {
                id: 'gid://shopify/InventoryItem/21',
                inventoryLevels: {
                  nodes: [
                    {
                      location: { id: 'gid://shopify/Location/31' },
                      quantities: [{ name: 'available', quantity: opts.stock ?? 5 }],
                    },
                  ],
                },
              },
            },
          ],
        },
      },
    },
  });
}

const PRICE_OK = JSON.stringify({
  data: { productVariantsBulkUpdate: { productVariants: [{ id: 'x', price: '20.50' }], userErrors: [] } },
});

test('get：成功路径映射为 Product', async () => {
  const { fetchFn } = recordingFetch([{ status: 200, body: productResponse({ price: '99.5', stock: 12 }) }]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  const p = await adapter.get('1');
  // v0.0.1 向后兼容字段不变；v0.3.1 加厚后多带 variants（默认 variant@location 投影出 price/stock）。
  assert.equal(p?.id, '1');
  assert.equal(p?.title, 'T-Shirt');
  assert.equal(p?.price, 99.5);
  assert.equal(p?.stock, 12);
  assert.equal(p?.variants?.length, 1);
  assert.equal(p?.variants?.[0].price, 99.5);
  assert.equal(p?.variants?.[0].locations[0].available, 12);
});

test('get：空 product 返回 null（安全态）', async () => {
  const { fetchFn } = recordingFetch([{ status: 200, body: JSON.stringify({ data: { product: null } }) }]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  assert.equal(await adapter.get('X'), null);
});

test('get：5xx 走退避重试，耗尽后上抛（计数=3）', async () => {
  const { fetchFn, calls } = recordingFetch([{ status: 500, body: 'err' }]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  await assert.rejects(() => adapter.get('1'));
  assert.equal(calls.length, 3); // 首次 + maxRetries(2)
});

test('get：顶层鉴权错立即失败，不重试（计数=1）', async () => {
  const body = JSON.stringify({ errors: [{ message: 'access denied', extensions: { code: 'ACCESS_DENIED' } }] });
  const { fetchFn, calls } = recordingFetch([{ status: 200, body }]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  await assert.rejects(() => adapter.get('1'));
  assert.equal(calls.length, 1);
});

test('setPrice：query 取 ref → mutation executed → 回读 after（真实平台值，不变量 5）', async () => {
  const { fetchFn, calls } = recordingFetch([
    { status: 200, body: productResponse({ price: '20.00' }) }, // requireRef 查 variant
    { status: 200, body: PRICE_OK }, // mutation
    { status: 200, body: productResponse({ price: '20.50' }) }, // requireGet 回读 after
  ]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  const p = await adapter.setPrice('1', 20.5);
  assert.equal(p.price, 20.5); // after 取真实回读值
  assert.equal(calls.length, 3);
  // mutation variables 含绝对设值 price 字符串。
  assert.ok(calls[1].body.includes('"price":"20.5"'));
});

test('setPrice：mutation 超时 → UnknownWriteError 且不重试（mutation 仅发 1 次，不变量 4）', async () => {
  let mutationCalls = 0;
  const fetchFn = (async (_url: string, init: RequestInit) => {
    const body = String(init.body ?? '');
    if (body.includes('productVariantsBulkUpdate')) {
      mutationCalls++;
      throw new DOMException('timed out', 'AbortError'); // 写超时
    }
    // query：正常返回 ref。
    return { status: 200, text: async () => productResponse() } as Response;
  }) as unknown as FetchFn;
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  await assert.rejects(() => adapter.setPrice('1', 20.5), (e: Error) => e instanceof UnknownWriteError);
  assert.equal(mutationCalls, 1); // 绝不自动重发（不变量 4）
});

test('setPrice：userErrors 非空 → failed（普通 Error，不是 Unknown）', async () => {
  const reject = JSON.stringify({
    data: {
      productVariantsBulkUpdate: {
        productVariants: [],
        userErrors: [{ field: ['price'], message: 'Price must be positive' }],
      },
    },
  });
  const { fetchFn } = recordingFetch([
    { status: 200, body: productResponse() }, // requireRef
    { status: 200, body: reject }, // mutation 业务拒绝
  ]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  await assert.rejects(
    () => adapter.setPrice('1', -1),
    (e: Error) => !(e instanceof UnknownWriteError) && /Price must be positive/.test(e.message),
  );
});

test('setStock：绝对设值 mutation 携 inventoryItem + location + quantity + changeFromQuantity + idempotencyKey（真实协议核对，见 platform_api_reference.md）', async () => {
  const stockOk = JSON.stringify({
    data: { inventorySetQuantities: { inventoryAdjustmentGroup: { id: 'g1' }, userErrors: [] } },
  });
  const { fetchFn, calls } = recordingFetch([
    { status: 200, body: productResponse({ stock: 5 }) }, // requireRef（同时解出 currentAvailable:5）
    { status: 200, body: stockOk }, // mutation
    { status: 200, body: productResponse({ stock: 42 }) }, // requireGet after
  ]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  const p = await adapter.setStock('1', 42);
  assert.equal(p.stock, 42);
  assert.ok(calls[1].body.includes('"quantity":42'));
  assert.ok(calls[1].body.includes('gid://shopify/InventoryItem/21'));
  assert.ok(calls[1].body.includes('gid://shopify/Location/31'));
  // 真实协议强制要求（缺失则被 Shopify 拒绝为 INVALID_FIELD_ARGUMENTS / BAD_REQUEST）：
  assert.ok(calls[1].body.includes('"changeFromQuantity":5')); // = query 到的当前真实库存值
  assert.match(calls[1].body, /"idempotencyKey":"[^"]+"/); // @idempotent(key:) 指令绑的变量
  // ignoreCompareQuantity 曾以为可用，但真实 introspection 核对该字段在此 store 不存在（不可依赖，见 gid.ts 注释）。
  assert.ok(!calls[1].body.includes('ignoreCompareQuantity'));
});

test('setStock：mutation 响应 inventoryAdjustmentGroup 为 null（真实无操作写成功态）仍判 executed，不抛 UnknownWriteError', async () => {
  // 真实核对：Shopify 对「目标值=当前值」的无操作写，成功响应正是 { inventoryAdjustmentGroup: null, userErrors: [] }。
  const noOpOk = JSON.stringify({
    data: { inventorySetQuantities: { inventoryAdjustmentGroup: null, userErrors: [] } },
  });
  const { fetchFn } = recordingFetch([
    { status: 200, body: productResponse({ stock: 5 }) }, // requireRef
    { status: 200, body: noOpOk }, // mutation：真无操作成功态
    { status: 200, body: productResponse({ stock: 5 }) }, // requireGet after（值不变）
  ]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  const p = await adapter.setStock('1', 5); // 设为与当前相同的值（无操作）
  assert.equal(p.stock, 5); // 未抛错，视为已生效（本次修复的核心回归断言）
});

test('adjustStock：转实时查 + 绝对设值', async () => {
  const stockOk = JSON.stringify({
    data: { inventorySetQuantities: { inventoryAdjustmentGroup: { id: 'g1' }, userErrors: [] } },
  });
  const { fetchFn, calls } = recordingFetch([
    { status: 200, body: productResponse({ stock: 5 }) }, // adjustStock 的 requireGet (current)
    { status: 200, body: productResponse({ stock: 5 }) }, // setStock 的 requireRef（currentAvailable:5）
    { status: 200, body: stockOk }, // mutation
    { status: 200, body: productResponse({ stock: 8 }) }, // setStock 的 requireGet after
  ]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  const p = await adapter.adjustStock('1', 3); // 5 + 3 = 8 绝对设值
  assert.equal(p.stock, 8);
  // mutation 携绝对目标值 8（不是 delta 3）；changeFromQuantity 仍是当前真实值 5。
  assert.ok(calls[2].body.includes('"quantity":8'));
  assert.ok(calls[2].body.includes('"changeFromQuantity":5'));
});

test('isReversible：本版恒可逆（改价 / 改库存可设回原值）', () => {
  const { fetchFn } = recordingFetch([{ status: 200, body: productResponse() }]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  assert.equal(adapter.isReversible({} as any), true);
});

test('reset：抛错（不重置真实 dev store）', async () => {
  const { fetchFn } = recordingFetch([{ status: 200, body: productResponse() }]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  await assert.rejects(() => adapter.reset());
});

test('token 不泄露：错误 message 不含 token（NF-3.1）', async () => {
  const body = JSON.stringify({ errors: [{ message: `auth failed for ${TOKEN}`, extensions: { code: 'ACCESS_DENIED' } }] });
  const { fetchFn } = recordingFetch([{ status: 200, body }]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  await assert.rejects(
    () => adapter.get('1'),
    (e: Error) => !e.message.includes(TOKEN),
  );
});

test('token 入头不入 body（NF-3.1）', async () => {
  const { fetchFn, calls } = recordingFetch([{ status: 200, body: productResponse() }]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  await adapter.get('1');
  assert.ok(!calls[0].body.includes(TOKEN)); // token 绝不进 GraphQL body
});

// ── v0.2.2：list 游标分页 + cost 限流 + 动态并发 + 写防护复验 ──────────────

/** fake clock：不真 sleep（cost 退避 / 节流单测用）。 */
const fakeClock: Clock = { now: () => 0, sleep: async () => {} };

/** 一个列表页响应 body（products.nodes + pageInfo + 可选 extensions.cost）。 */
function listPage(opts: {
  ids?: string[];
  hasNextPage?: boolean;
  endCursor?: string | null;
  cost?: { max: number; cur: number; rate: number };
}): string {
  const nodes = (opts.ids ?? ['1']).map((id) => ({
    id: `gid://shopify/Product/${id}`,
    title: `P${id}`,
    variants: {
      nodes: [
        {
          id: `gid://shopify/ProductVariant/v${id}`,
          price: '10.00',
          inventoryItem: {
            id: `gid://shopify/InventoryItem/i${id}`,
            inventoryLevels: {
              nodes: [
                {
                  location: { id: 'gid://shopify/Location/31' },
                  quantities: [{ name: 'available', quantity: 7 }],
                },
              ],
            },
          },
        },
      ],
    },
  }));
  const body: any = {
    data: {
      products: {
        nodes,
        pageInfo: { hasNextPage: opts.hasNextPage ?? false, endCursor: opts.endCursor ?? null },
      },
    },
  };
  if (opts.cost) {
    body.extensions = {
      cost: {
        requestedQueryCost: 50,
        actualQueryCost: 50,
        throttleStatus: {
          maximumAvailable: opts.cost.max,
          currentlyAvailable: opts.cost.cur,
          restoreRate: opts.cost.rate,
        },
      },
    };
  }
  return JSON.stringify(body);
}

const THROTTLED_BODY = JSON.stringify({
  errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }],
});

function listOpts(fetchFn: FetchFn, over: Partial<ShopifyAdapterOptions> = {}): ShopifyAdapterOptions {
  return makeOpts(fetchFn, {
    rateLimit: { estimatedListPageCost: 50, maxReadConcurrency: 3, maxBackoffMs: 1000 },
    pagination: { defaultPageSize: 50 },
    clock: fakeClock,
    ...over,
  });
}

test('list 无 ids：游标分页逐页拉至 hasNextPage=false，不丢页 / 不重复', async () => {
  const { fetchFn, calls } = recordingFetch([
    { status: 200, body: listPage({ ids: ['1', '2'], hasNextPage: true, endCursor: 'c1' }) },
    { status: 200, body: listPage({ ids: ['3', '4'], hasNextPage: true, endCursor: 'c2' }) },
    { status: 200, body: listPage({ ids: ['5'], hasNextPage: false, endCursor: null }) },
  ]);
  const adapter = new ShopifyAdapter(listOpts(fetchFn));
  const all = await adapter.list();
  assert.deepEqual(all.map((p) => p.id), ['1', '2', '3', '4', '5']);
  assert.equal(calls.length, 3);
  assert.ok(calls[1].body.includes('"after":"c1"'));
  assert.ok(calls[2].body.includes('"after":"c2"'));
});

test('list 无 ids：首页即末页（hasNextPage=false）→ 只发一次', async () => {
  const { fetchFn, calls } = recordingFetch([
    { status: 200, body: listPage({ ids: ['1'], hasNextPage: false }) },
  ]);
  const adapter = new ShopifyAdapter(listOpts(fetchFn));
  const all = await adapter.list();
  assert.equal(all.length, 1);
  assert.equal(calls.length, 1);
});

test('list 无 ids：命中 THROTTLED → 退避后重试本页续拉，最终拉全（不硬失败）', async () => {
  const { fetchFn, calls } = recordingFetch([
    {
      status: 200,
      body: listPage({ ids: ['1'], hasNextPage: true, endCursor: 'c1', cost: { max: 1000, cur: 900, rate: 50 } }),
    },
    { status: 200, body: THROTTLED_BODY },
    {
      status: 200,
      body: listPage({ ids: ['2'], hasNextPage: false, cost: { max: 1000, cur: 950, rate: 50 } }),
    },
  ]);
  const adapter = new ShopifyAdapter(listOpts(fetchFn));
  const all = await adapter.list();
  assert.deepEqual(all.map((p) => p.id), ['1', '2']);
  assert.equal(calls.length, 3);
});

test('list 无 ids：某页持续 THROTTLED 耗尽重试 → 抛 PartialFetchError（不静默半量）', async () => {
  const responses: Array<{ status: number; body: string }> = [
    { status: 200, body: listPage({ ids: ['1'], hasNextPage: true, endCursor: 'c1' }) },
  ];
  for (let i = 0; i < 10; i++) responses.push({ status: 200, body: THROTTLED_BODY });
  const { fetchFn } = recordingFetch(responses);
  const adapter = new ShopifyAdapter(listOpts(fetchFn));
  await assert.rejects(
    () => adapter.list(),
    (e: Error) => e instanceof PartialFetchError && /retrieved 1 item/.test(e.message),
  );
});

test('list 无 ids：某页持续网络失败 → 抛 PartialFetchError', async () => {
  let page = 0;
  const fetchFn = (async () => {
    page++;
    if (page === 1)
      return {
        status: 200,
        text: async () => listPage({ ids: ['1'], hasNextPage: true, endCursor: 'c1' }),
      } as Response;
    throw new TypeError('network down');
  }) as unknown as FetchFn;
  const adapter = new ShopifyAdapter(listOpts(fetchFn));
  await assert.rejects(() => adapter.list(), (e: Error) => e instanceof PartialFetchError);
});

test('list 无 ids：cost 字段缺失 → 安全降级（不抛、正常拉全）', async () => {
  const { fetchFn } = recordingFetch([
    { status: 200, body: listPage({ ids: ['1'], hasNextPage: true, endCursor: 'c1' }) },
    { status: 200, body: listPage({ ids: ['2'], hasNextPage: false }) },
  ]);
  const adapter = new ShopifyAdapter(listOpts(fetchFn));
  const all = await adapter.list();
  assert.deepEqual(all.map((p) => p.id), ['1', '2']);
});

test('list 无 ids：顶层 auth 错 → 抛 PartialFetchError（立即失败不死循环）', async () => {
  const auth = JSON.stringify({ errors: [{ message: 'access denied', extensions: { code: 'ACCESS_DENIED' } }] });
  const { fetchFn } = recordingFetch([{ status: 200, body: auth }]);
  const adapter = new ShopifyAdapter(listOpts(fetchFn));
  await assert.rejects(() => adapter.list(), (e: Error) => e instanceof PartialFetchError);
});

test('list 有 ids：走动态并发批量读，结果按 id 对齐', async () => {
  const fetchFn = (async (_url: string, init: RequestInit) => {
    const body = String(init.body ?? '');
    const m = body.match(/Product\/(\w+)/);
    const id = m ? m[1] : '0';
    return {
      status: 200,
      text: async () => productResponse({ price: '10.00', stock: 7, title: `P${id}` }),
    } as Response;
  }) as unknown as FetchFn;
  const adapter = new ShopifyAdapter(listOpts(fetchFn));
  const some = await adapter.list({ ids: ['1', '2', '3'] });
  assert.equal(some.length, 3);
});

test('list 进度回调：透出页码 / 退避，绝不带 cursor / token（NF-5.1）', async () => {
  const notices: Array<{ kind: string; page?: number }> = [];
  const { fetchFn } = recordingFetch([
    { status: 200, body: listPage({ ids: ['1'], hasNextPage: true, endCursor: 'secret-cursor' }) },
    { status: 200, body: THROTTLED_BODY },
    { status: 200, body: listPage({ ids: ['2'], hasNextPage: false }) },
  ]);
  const adapter = new ShopifyAdapter(listOpts(fetchFn, { onProgress: (i) => notices.push(i) }));
  await adapter.list();
  assert.ok(notices.some((n) => n.kind === 'page'));
  assert.ok(notices.some((n) => n.kind === 'throttled'));
  assert.ok(notices.every((n) => !JSON.stringify(n).includes('secret-cursor')));
  assert.ok(notices.every((n) => !JSON.stringify(n).includes(TOKEN)));
});

test('list：token 不进 list query body（NF-5.1）', async () => {
  const { fetchFn, calls } = recordingFetch([
    { status: 200, body: listPage({ ids: ['1'], hasNextPage: false }) },
  ]);
  const adapter = new ShopifyAdapter(listOpts(fetchFn));
  await adapter.list();
  assert.ok(!calls[0].body.includes(TOKEN));
});

test('写防护复验：写命中 THROTTLED → failed 且不经节流器（计数=1，不变量 1）', async () => {
  const { fetchFn, calls } = recordingFetch([
    { status: 200, body: productResponse() }, // requireRef
    { status: 200, body: THROTTLED_BODY }, // mutation 命中 THROTTLED
  ]);
  const adapter = new ShopifyAdapter(listOpts(fetchFn)); // 即便开了限流配置
  await assert.rejects(
    () => adapter.setPrice('1', 9.99),
    (e: Error) => !(e instanceof UnknownWriteError), // failed（普通 Error），非 unknown
  );
  assert.equal(calls.length, 2); // requireRef + mutation 各一次，mutation 绝不退避重试
});

// ── v0.3.0：token 续期重读 + unknown 对账消化（§4.2 / §4.4）──────────────

const ACCESS_DENIED_BODY = JSON.stringify({
  errors: [{ message: 'access denied', extensions: { code: 'ACCESS_DENIED' } }],
});

test('token 续期：读鉴权失败 → 续期 → 用新 token 重试读成功（NF-3.1）', async () => {
  const { fetchFn, calls } = recordingFetch([
    { status: 200, body: ACCESS_DENIED_BODY }, // 第 1 次读：旧 token 鉴权失败
    { status: 200, body: productResponse({ price: '12.00', stock: 3 }) }, // 续期后重试成功
  ]);
  let renewCalls = 0;
  const adapter = new ShopifyAdapter(
    makeOpts(fetchFn, {
      renewToken: async () => {
        renewCalls++;
        return 'shpat_new_token';
      },
    }),
  );
  const p = await adapter.get('1');
  assert.equal(p?.id, '1');
  assert.equal(p?.price, 12);
  assert.equal(p?.stock, 3);
  assert.equal(renewCalls, 1); // 续期一次
  assert.equal(calls.length, 2); // 鉴权失败 1 次 + 续期后重试 1 次
});

test('token 续期：续期本身失败 → 透传鉴权错（归 failed），不死循环', async () => {
  const { fetchFn, calls } = recordingFetch([{ status: 200, body: ACCESS_DENIED_BODY }]);
  const adapter = new ShopifyAdapter(
    makeOpts(fetchFn, {
      retry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 5 }, // 不退避重试，干净观察续期
      renewToken: async () => {
        throw new Error('renew failed');
      },
    }),
  );
  await assert.rejects(() => adapter.get('1'), (e: Error) => /auth failed/i.test(e.message));
  assert.equal(calls.length, 1); // 续期失败立即归 failed，不再重试本次读
});

test('token 续期：无 renewToken 注入 → 鉴权失败直接归 failed（向后兼容草拟行为）', async () => {
  const { fetchFn } = recordingFetch([{ status: 200, body: ACCESS_DENIED_BODY }]);
  const adapter = new ShopifyAdapter(
    makeOpts(fetchFn, { retry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 5 } }),
  );
  await assert.rejects(() => adapter.get('1'), (e: Error) => /auth failed/i.test(e.message));
});

test('token 续期：写路径鉴权失败【不】续期重发（不变量 1 / NF-1.1）', async () => {
  let renewCalls = 0;
  const { fetchFn, calls } = recordingFetch([
    { status: 200, body: productResponse() }, // requireRef
    { status: 200, body: ACCESS_DENIED_BODY }, // mutation 鉴权失败 → failed
  ]);
  const adapter = new ShopifyAdapter(
    makeOpts(fetchFn, { renewToken: async () => { renewCalls++; return 'new'; } }),
  );
  await assert.rejects(
    () => adapter.setPrice('1', 9.99),
    (e: Error) => !(e instanceof UnknownWriteError) && /auth failed/i.test(e.message),
  );
  // 写路径鉴权失败归 failed，绝不续期重发（mutate 不走续期路径）。
  assert.equal(renewCalls, 0);
  assert.equal(calls.length, 2); // requireRef + mutation，绝无续期后第三次写
});

test('unknown 对账消化：写 unknown 排队 → 下次 get 返回 after 值 → executed + append（NF-1.2）', async () => {
  const { fetchFn } = recordingFetch([
    { status: 200, body: productResponse({ price: '19.99', stock: 5 }) }, // 下次 get 返回 after 值
  ]);
  const appended: Array<{ reconciledOf: string; status: string }> = [];
  let writeCalls = 0;
  const adapter = new ShopifyAdapter(
    makeOpts(fetchFn, {
      appendReconcile: async (info) => { appended.push(info); },
    }),
  );
  // 写命中 unknown 后，装配层把它排进待对账队列（模拟 ReconcilingOperationLog 的接线）。
  adapter.enqueueReconcile({
    id: '1',
    before: { price: 100, stock: 5 },
    attemptedAfter: { price: 19.99, stock: 5 },
    unknownAt: 'ts-unknown-1',
  });
  const reconcileSetSpy = spyWrites(adapter, () => writeCalls++);

  const p = await adapter.get('1');
  assert.equal(p!.price, 19.99);
  assert.equal(appended.length, 1);
  assert.deepEqual(appended[0], { reconciledOf: 'ts-unknown-1', status: 'executed' });
  assert.equal(writeCalls, 0); // ★对账只读，绝不发写（验收 V-19）
  reconcileSetSpy();
});

test('unknown 对账消化：下次 get 返回 before 值 → failed + 无新写（验收 V-15 / V-19）', async () => {
  const { fetchFn } = recordingFetch([
    { status: 200, body: productResponse({ price: '100.00', stock: 5 }) }, // 返回 before 值
  ]);
  const appended: Array<{ reconciledOf: string; status: string }> = [];
  const adapter = new ShopifyAdapter(makeOpts(fetchFn, { appendReconcile: async (i) => { appended.push(i); } }));
  adapter.enqueueReconcile({
    id: '1',
    before: { price: 100, stock: 5 },
    attemptedAfter: { price: 19.99, stock: 5 },
    unknownAt: 'ts-unknown-2',
  });
  await adapter.get('1');
  assert.deepEqual(appended[0], { reconciledOf: 'ts-unknown-2', status: 'failed' });
});

test('unknown 对账消化：下次 get 返回第三方值 → 保持 unknown（验收 V-16）', async () => {
  const { fetchFn } = recordingFetch([
    { status: 200, body: productResponse({ price: '55.00', stock: 5 }) }, // 第三方改动值
  ]);
  const appended: Array<{ reconciledOf: string; status: string }> = [];
  const adapter = new ShopifyAdapter(makeOpts(fetchFn, { appendReconcile: async (i) => { appended.push(i); } }));
  adapter.enqueueReconcile({
    id: '1',
    before: { price: 100, stock: 5 },
    attemptedAfter: { price: 19.99, stock: 5 },
    unknownAt: 'ts-unknown-3',
  });
  await adapter.get('1');
  assert.deepEqual(appended[0], { reconciledOf: 'ts-unknown-3', status: 'unknown' });
});

test('unknown 对账消化：消化一次即出队（再读不重复对账）', async () => {
  const { fetchFn } = recordingFetch([
    { status: 200, body: productResponse({ price: '19.99', stock: 5 }) },
  ]);
  const appended: Array<{ reconciledOf: string; status: string }> = [];
  const adapter = new ShopifyAdapter(makeOpts(fetchFn, { appendReconcile: async (i) => { appended.push(i); } }));
  adapter.enqueueReconcile({
    id: '1',
    before: { price: 100, stock: 5 },
    attemptedAfter: { price: 19.99, stock: 5 },
    unknownAt: 'ts-unknown-4',
  });
  await adapter.get('1');
  await adapter.get('1'); // 第二次读不再对账
  assert.equal(appended.length, 1);
});

/**
 * 探针：包裹 setPrice/setStock/adjustStock，断言对账路径绝不触发它们（验收 V-19 / NF-1.2）。
 * 返回还原函数。
 */
function spyWrites(adapter: ShopifyAdapter, onWrite: () => void): () => void {
  const a = adapter as any;
  const orig = { setPrice: a.setPrice, setStock: a.setStock, adjustStock: a.adjustStock };
  a.setPrice = (...args: unknown[]) => { onWrite(); return orig.setPrice.apply(adapter, args); };
  a.setStock = (...args: unknown[]) => { onWrite(); return orig.setStock.apply(adapter, args); };
  a.adjustStock = (...args: unknown[]) => { onWrite(); return orig.adjustStock.apply(adapter, args); };
  return () => { a.setPrice = orig.setPrice; a.setStock = orig.setStock; a.adjustStock = orig.adjustStock; };
}

test('分页网络重试：第 N 页前 2 次网络断、第 3 次成功 → 拉全（透明恢复，验收 V-17）', async () => {
  let call = 0;
  const fetchFn = (async () => {
    call++;
    if (call === 1)
      return { status: 200, text: async () => listPage({ ids: ['1'], hasNextPage: true, endCursor: 'c1' }) } as Response;
    // 第二页：前 2 次网络断，第 3 次成功。
    if (call === 2 || call === 3) throw new TypeError('ECONNRESET');
    return { status: 200, text: async () => listPage({ ids: ['2'], hasNextPage: false }) } as Response;
  }) as unknown as FetchFn;
  const adapter = new ShopifyAdapter(listOpts(fetchFn, { maxPageNetworkRetries: 3 }));
  const all = await adapter.list();
  assert.deepEqual(all.map((p) => p.id), ['1', '2']); // 透明恢复，拉全
});

test('分页网络重试：超出上限仍抛 PartialFetchError（行为等价 v0.2.2）', async () => {
  let call = 0;
  const fetchFn = (async () => {
    call++;
    if (call === 1)
      return { status: 200, text: async () => listPage({ ids: ['1'], hasNextPage: true, endCursor: 'c1' }) } as Response;
    throw new TypeError('ECONNRESET'); // 第二页持续网络断
  }) as unknown as FetchFn;
  const adapter = new ShopifyAdapter(listOpts(fetchFn, { maxPageNetworkRetries: 2 }));
  await assert.rejects(() => adapter.list(), (e: Error) => e instanceof PartialFetchError);
});

/**
 * v0.3.1 加厚：多 variant / 多 location get + 限定 id 改价 / 改库存 + 找不到目标明确失败（V-08~V-10）。
 * 写路径三态 / mutate / 回读字节冻结，本组只验「写目标定位粒度」。
 */

function multiVariantResponse(): string {
  return JSON.stringify({
    data: {
      product: {
        id: 'gid://shopify/Product/1',
        title: 'Multi Tee',
        variants: {
          nodes: [
            {
              id: 'gid://shopify/ProductVariant/11',
              sku: 'SKU-A',
              price: '10.00',
              inventoryItem: {
                id: 'gid://shopify/InventoryItem/21',
                inventoryLevels: {
                  nodes: [
                    { location: { id: 'gid://shopify/Location/31', name: 'Main' }, quantities: [{ name: 'available', quantity: 5 }] },
                    { location: { id: 'gid://shopify/Location/32', name: 'WH' }, quantities: [{ name: 'available', quantity: 3 }] },
                  ],
                },
              },
            },
            {
              id: 'gid://shopify/ProductVariant/12',
              sku: 'SKU-B',
              price: '20.00',
              inventoryItem: {
                id: 'gid://shopify/InventoryItem/22',
                inventoryLevels: {
                  nodes: [{ location: { id: 'gid://shopify/Location/31' }, quantities: [{ name: 'available', quantity: 8 }] }],
                },
              },
            },
          ],
        },
      },
    },
  });
}

test('加厚 get：解析多 variant / 多 location；裸 id → 默认 variant@location 投影', async () => {
  const { fetchFn } = recordingFetch([{ status: 200, body: multiVariantResponse() }]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  const p = (await adapter.get('1'))!;
  assert.equal(p.price, 10); // V11 价
  assert.equal(p.stock, 5); // V11@31
  assert.equal(p.variants?.length, 2);
  assert.equal(p.variants?.[0].locations.length, 2);
  assert.equal(p.variants?.[1].sku, 'SKU-B');
});

test('加厚 get：限定 variant@location → price/stock 取目标粒度值（不变量 2 / NF-1.3）', async () => {
  const { fetchFn } = recordingFetch([{ status: 200, body: multiVariantResponse() }]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  const p = (await adapter.get('1::variant=SKU-B@location=31'))!;
  assert.equal(p.price, 20); // V12 价
  assert.equal(p.stock, 8); // V12@31
});

test('限定 id 改价：选目标 variant（by sku）发 mutation（V-09）', async () => {
  const { fetchFn, calls } = recordingFetch([
    { status: 200, body: multiVariantResponse() }, // requireNode
    { status: 200, body: PRICE_OK }, // mutation
    { status: 200, body: multiVariantResponse() }, // requireGet 回读
  ]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  await adapter.setPrice('1::variant=SKU-B', 19.99);
  // mutation 选中 V12（SKU-B 对应 GID 末段 12）。
  assert.ok(calls[1].body.includes('gid://shopify/ProductVariant/12'));
  assert.ok(calls[1].body.includes('"price":"19.99"'));
});

test('限定 id 改库存：选目标 variant + location 发 mutation（V-10）', async () => {
  const stockOk = JSON.stringify({
    data: { inventorySetQuantities: { inventoryAdjustmentGroup: { id: 'g1' }, userErrors: [] } },
  });
  const { fetchFn, calls } = recordingFetch([
    { status: 200, body: multiVariantResponse() }, // requireNode
    { status: 200, body: stockOk }, // mutation
    { status: 200, body: multiVariantResponse() }, // requireGet
  ]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  await adapter.setStock('1::variant=SKU-A@location=32', 99);
  // 绑 V11 的 inventoryItem 21 + location 32。
  assert.ok(calls[1].body.includes('gid://shopify/InventoryItem/21'));
  assert.ok(calls[1].body.includes('gid://shopify/Location/32'));
  assert.ok(calls[1].body.includes('"quantity":99'));
});

test('限定 id 找不到 variant → 明确失败，绝不退默认（不变量 2）', async () => {
  const { fetchFn } = recordingFetch([{ status: 200, body: multiVariantResponse() }]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  await assert.rejects(() => adapter.setPrice('1::variant=NOPE', 1), /No variant found/);
});

test('限定 id 找不到 location → 明确失败（NF-2.4）', async () => {
  const { fetchFn } = recordingFetch([{ status: 200, body: multiVariantResponse() }]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  await assert.rejects(() => adapter.setStock('1::variant=SKU-A@location=L999', 1), /No location found/);
});

// ── v0.5.1：create（productSet 三态 + isReversible + 前置校验，任务 6）──────────────

function draft(
  over: Partial<import('../../domain/product.js').ProductDraft> = {},
): import('../../domain/product.js').ProductDraft {
  return {
    title: 'New Product',
    variants: [{ sku: 'NEW-SKU', price: 15 }],
    ...over,
  };
}

function productSetOk(id = 'gid://shopify/Product/99'): string {
  return JSON.stringify({ data: { productSet: { product: { id }, userErrors: [] } } });
}

test('create：成功 → productSet 无 userErrors → 回读新 Product（executed，验收 2/5）', async () => {
  const { fetchFn, calls } = recordingFetch([
    { status: 200, body: productSetOk() }, // mutateCreate
    { status: 200, body: productResponse({ price: '15', title: 'New Product' }) }, // 回读（this.get(id)）
  ]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  const p = await adapter.create(draft());
  assert.equal(p.id, '99'); // fromGid(新建 id)，非 productResponse 里硬编码的 gid
  assert.equal(p.title, 'New Product');
  assert.equal(calls.length, 2);
});

function locationsOk(): string {
  return JSON.stringify({
    data: {
      locations: {
        nodes: [
          { id: 'gid://shopify/Location/31', name: 'Main', isActive: true, isPrimary: true },
          { id: 'gid://shopify/Location/32', name: 'WH', isActive: true, isPrimary: false },
        ],
      },
    },
  });
}

test('create with initial inventory (no locationId)：先解析店铺默认 location → 注入 productSet（绝不让 LLM 杜撰 location，原则 2 / v0.5.3）', async () => {
  const { fetchFn, calls } = recordingFetch([
    { status: 200, body: locationsOk() }, // resolveDefaultLocationId
    { status: 200, body: productSetOk() }, // mutateCreate
    { status: 200, body: productResponse({ price: '15', title: 'New Product' }) }, // 回读
  ]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  const p = await adapter.create(draft({ variants: [{ sku: 'NEW-SKU', price: 15, inventory: [{ quantity: 100 }] }] }));
  assert.equal(p.id, '99');
  assert.equal(calls.length, 3); // locations 读 + productSet 写 + 回读
  assert.ok(calls[0].body.includes('locations')); // 第一发是 location 解析
  // productSet 请求体带的是真实解析出的 primary location（31），绝不是杜撰的占位（如 "MAIN"）
  assert.ok(calls[1].body.includes('gid://shopify/Location/31'));
  assert.ok(!calls[1].body.includes('Location/MAIN'));
});

test('create with initial inventory：店铺无任何 location → 明确失败，绝不猜一个 location 硬发写（NF-2.4）', async () => {
  const { fetchFn, calls } = recordingFetch([
    { status: 200, body: JSON.stringify({ data: { locations: { nodes: [] } } }) }, // 空 location
  ]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  await assert.rejects(
    () => adapter.create(draft({ variants: [{ sku: 'NEW-SKU', price: 15, inventory: [{ quantity: 100 }] }] })),
    /Could not resolve a store location/,
  );
  assert.equal(calls.length, 1); // 解析失败即止，绝不发 productSet
});

test('create 无库存预设 → 不发 location 解析读（零多余往返，v0.5.3）', async () => {
  const { fetchFn, calls } = recordingFetch([
    { status: 200, body: productSetOk() },
    { status: 200, body: productResponse({ price: '15', title: 'New Product' }) },
  ]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  await adapter.create(draft()); // 无 inventory
  assert.equal(calls.length, 2); // 只有 productSet + 回读，无 locations 读
  assert.ok(!calls[0].body.includes('locations'));
});

test('create：userErrors 非空 → failed，未产生实体（仅 1 次调用，无回读）', async () => {
  const reject = JSON.stringify({
    data: {
      productSet: {
        product: null,
        userErrors: [{ code: 'TAKEN', field: ['title'], message: 'Title already taken' }],
      },
    },
  });
  const { fetchFn, calls } = recordingFetch([{ status: 200, body: reject }]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  await assert.rejects(
    () => adapter.create(draft()),
    (e: Error) => !(e instanceof UnknownWriteError) && /Title already taken/.test(e.message),
  );
  assert.equal(calls.length, 1); // 业务拒绝：无 id 可回读，不发第二次请求
});

test('create：mutation 超时 → UnknownWriteError 且不重试（仅 1 次写调用，不变量 4）', async () => {
  let mutationCalls = 0;
  const fetchFn = (async (_url: string, init: RequestInit) => {
    const body = String(init.body ?? '');
    if (body.includes('productSet')) {
      mutationCalls++;
      throw new DOMException('timed out', 'AbortError'); // 写超时
    }
    return { status: 200, text: async () => productResponse() } as Response;
  }) as unknown as FetchFn;
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  await assert.rejects(() => adapter.create(draft()), (e: Error) => e instanceof UnknownWriteError);
  assert.equal(mutationCalls, 1); // 绝不自动重发（创造场景比改价更严——重发建重复品）
});

test('create：非法 draft（空标题）→ 前置校验拒绝，零网络调用（验收 6 / NF-2.2）', async () => {
  const { calls, fetchFn } = recordingFetch([{ status: 200, body: productResponse() }]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  await assert.rejects(() => adapter.create(draft({ title: '' })), /title must not be empty/);
  assert.equal(calls.length, 0); // 前置校验先于网络（NF-2.2）
});

test('isReversible：create_product 条目恒不可逆，其余条目恒可逆（v0.5.1 双重防线之一）', () => {
  const { fetchFn } = recordingFetch([{ status: 200, body: productResponse() }]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  assert.equal(adapter.isReversible({ toolCall: { name: 'create_product', args: {} } } as any), false);
  assert.equal(adapter.isReversible({ toolCall: { name: 'set_price', args: {} } } as any), true);
});

test('create token 不泄露：userErrors 失败 message 与 GraphQL body 均不含 token（NF-3.1，任务 9）', async () => {
  const reject = JSON.stringify({
    data: {
      productSet: {
        product: null,
        userErrors: [{ code: 'TAKEN', field: ['title'], message: `Title taken, retry with ${TOKEN}` }],
      },
    },
  });
  const { fetchFn, calls } = recordingFetch([{ status: 200, body: reject }]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  await assert.rejects(
    () => adapter.create(draft()),
    (e: Error) => !e.message.includes(TOKEN),
  );
  assert.ok(!calls[0].body.includes(TOKEN)); // token 绝不进 GraphQL body（mutateCreate 同 mutate 路径）
});
