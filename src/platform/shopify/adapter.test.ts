import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ShopifyAdapter, type ShopifyAdapterOptions } from './adapter.js';
import type { FetchFn } from './graphqlClient.js';
import { UnknownWriteError } from '../writeOutcome.js';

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
  assert.deepEqual(p, { id: '1', title: 'T-Shirt', price: 99.5, stock: 12 });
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

test('setStock：绝对设值 mutation 携 inventoryItem + location + quantity', async () => {
  const stockOk = JSON.stringify({
    data: { inventorySetQuantities: { inventoryAdjustmentGroup: { id: 'g1' }, userErrors: [] } },
  });
  const { fetchFn, calls } = recordingFetch([
    { status: 200, body: productResponse({ stock: 5 }) }, // requireRef
    { status: 200, body: stockOk }, // mutation
    { status: 200, body: productResponse({ stock: 42 }) }, // requireGet after
  ]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  const p = await adapter.setStock('1', 42);
  assert.equal(p.stock, 42);
  assert.ok(calls[1].body.includes('"quantity":42'));
  assert.ok(calls[1].body.includes('gid://shopify/InventoryItem/21'));
  assert.ok(calls[1].body.includes('gid://shopify/Location/31'));
});

test('adjustStock：转实时查 + 绝对设值', async () => {
  const stockOk = JSON.stringify({
    data: { inventorySetQuantities: { inventoryAdjustmentGroup: { id: 'g1' }, userErrors: [] } },
  });
  const { fetchFn, calls } = recordingFetch([
    { status: 200, body: productResponse({ stock: 5 }) }, // adjustStock 的 requireGet (current)
    { status: 200, body: productResponse({ stock: 5 }) }, // setStock 的 requireRef
    { status: 200, body: stockOk }, // mutation
    { status: 200, body: productResponse({ stock: 8 }) }, // setStock 的 requireGet after
  ]);
  const adapter = new ShopifyAdapter(makeOpts(fetchFn));
  const p = await adapter.adjustStock('1', 3); // 5 + 3 = 8 绝对设值
  assert.equal(p.stock, 8);
  // mutation 携绝对目标值 8（不是 delta 3）。
  assert.ok(calls[2].body.includes('"quantity":8'));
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
