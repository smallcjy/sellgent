import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { ShopifyAdapter, type ShopifyAdapterOptions } from './adapter.js';
import type { FetchFn } from './graphqlClient.js';
import { UnknownWriteError } from '../writeOutcome.js';
import { PartialFetchError } from './errors.js';
import type { Clock } from './costThrottle.js';

/**
 * 回归基线全链路桩驱动测（v0.3.0，§4.6 / 验收 V-20）。
 *
 * 用提交在仓库里的 fixture（token=REDACTED / GID 固定占位）经 stub fetch 注入适配器，覆盖
 * R-01 ~ R-12 全链路场景，断言每个场景对外可观察行为稳定。无任何凭证、无真实网络 → CI 全绿。
 * fixture 由 record.ts（env gate）从真实 dev store 刷新并强制脱敏；本测只消费、永不联网。
 *
 * 守护「契约 + 端到端硬化」不回归：错误码归类 / token 续期 / unknown 对账 / 分页重试 / 写防护
 * 任何一项被破坏，对应 R-* 用例失败。
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(__dirname, '__fixtures__', 'regression.json');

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

function opts(fetchFn: FetchFn, over: Partial<ShopifyAdapterOptions> = {}): ShopifyAdapterOptions {
  return {
    shop: 'demo.myshopify.com',
    accessToken: TOKEN,
    apiVersion: '2026-04',
    timeoutMs: 1000,
    writeTimeoutMs: 1000,
    retry: { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 5 },
    fetchFn,
    rateLimit: { estimatedListPageCost: 50, maxReadConcurrency: 3, maxBackoffMs: 100 },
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

test('R-01 读成功：get 映射 fixture 为 Product', async () => {
  const { fetchFn } = replay([await fx('product_ok')]);
  const p = await new ShopifyAdapter(opts(fetchFn)).get('1');
  assert.deepEqual(p, {
    id: '1',
    title: 'Fixture Tee',
    price: 20,
    stock: 5,
    variants: [
      {
        id: 'PLACEHOLDER11',
        sku: undefined,
        price: 20,
        locations: [{ locationId: 'PLACEHOLDER31', locationName: undefined, available: 5 }],
      },
    ],
  });
});

test('R-02 读未命中：product:null → null（安全态）', async () => {
  const { fetchFn } = replay([await fx('product_null')]);
  assert.equal(await new ShopifyAdapter(opts(fetchFn)).get('1'), null);
});

test('R-03 改价成功：query → mutation → 回读 after', async () => {
  const { fetchFn } = replay([await fx('product_ok'), await fx('price_ok'), await fx('product_after_price_999')]);
  const p = await new ShopifyAdapter(opts(fetchFn)).setPrice('1', 9.99);
  assert.equal(p.price, 9.99);
});

test('R-04 业务拒绝：userErrors → failed（普通 Error，非 unknown）', async () => {
  const { fetchFn } = replay([await fx('product_ok'), await fx('price_user_error')]);
  await assert.rejects(
    () => new ShopifyAdapter(opts(fetchFn)).setPrice('1', -1),
    (e: Error) => !(e instanceof UnknownWriteError) && /Price must be positive/.test(e.message),
  );
});

test('R-05 写超时：→ UnknownWriteError 且 mutation 仅发一次（不变量 4）', async () => {
  let mutationCalls = 0;
  const productOk = await fx('product_ok');
  const fetchFn = (async (_url: string, init: RequestInit) => {
    const body = String(init.body ?? '');
    if (body.includes('productVariantsBulkUpdate')) {
      mutationCalls++;
      throw new DOMException('timeout', 'AbortError');
    }
    return { status: 200, text: async () => productOk } as Response;
  }) as unknown as FetchFn;
  await assert.rejects(
    () => new ShopifyAdapter(opts(fetchFn)).setPrice('1', 9.99),
    (e: Error) => e instanceof UnknownWriteError,
  );
  assert.equal(mutationCalls, 1);
});

test('R-06 鉴权失败 + 续期成功：读续期后重试拿到结果', async () => {
  const { fetchFn } = replay([await fx('err_access_denied'), await fx('product_ok')]);
  let renew = 0;
  const p = await new ShopifyAdapter(
    opts(fetchFn, { retry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 5 }, renewToken: async () => { renew++; return 'shpat_new'; } }),
  ).get('1');
  assert.equal(p!.price, 20);
  assert.equal(renew, 1);
});

test('R-07 鉴权失败 + 无续期：归 failed', async () => {
  const { fetchFn } = replay([await fx('err_access_denied')]);
  await assert.rejects(
    () => new ShopifyAdapter(opts(fetchFn, { retry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 5 } })).get('1'),
    (e: Error) => /auth failed/i.test(e.message),
  );
});

test('R-08 长尾错误码：MAX_COST_EXCEEDED 读 → 立即失败（invalid_request，不退避）', async () => {
  const { fetchFn, calls } = replay([await fx('err_max_cost_exceeded')]);
  await assert.rejects(() => new ShopifyAdapter(opts(fetchFn)).get('1'));
  assert.equal(calls.length, 1); // invalid_request 不重试
});

test('R-09 写防护硬门：写命中 THROTTLED → failed，绝不退避重试（计数=2）', async () => {
  const { fetchFn, calls } = replay([await fx('product_ok'), await fx('err_throttled')]);
  await assert.rejects(
    () => new ShopifyAdapter(opts(fetchFn)).setPrice('1', 9.99),
    (e: Error) => !(e instanceof UnknownWriteError),
  );
  assert.equal(calls.length, 2); // requireRef + mutation，mutation 不重试
});

test('R-10 分页拉全量：逐页承接 cursor 至 hasNextPage=false', async () => {
  const { fetchFn, calls } = replay([await fx('list_page1'), await fx('list_page2_last')]);
  const all = await new ShopifyAdapter(opts(fetchFn)).list();
  assert.deepEqual(all.map((p) => p.id), ['PLACEHOLDER1', 'PLACEHOLDER2']);
  assert.ok(calls[1].body.includes('REDACTED_CURSOR_1')); // 第二页承接首页 cursor
});

test('R-11 分页限流：中途 THROTTLED → 退避重试本页 → 拉全', async () => {
  const { fetchFn } = replay([await fx('list_page1'), await fx('err_throttled'), await fx('list_page2_last')]);
  const all = await new ShopifyAdapter(opts(fetchFn)).list();
  assert.deepEqual(all.map((p) => p.id), ['PLACEHOLDER1', 'PLACEHOLDER2']);
});

test('R-12 unknown 对账：写 unknown 排队 → 下次 get 命中 after → executed 留痕（绝不发写）', async () => {
  const { fetchFn } = replay([await fx('product_after_price_999')]);
  const appended: Array<{ reconciledOf: string; status: string }> = [];
  const adapter = new ShopifyAdapter(opts(fetchFn, { appendReconcile: async (i) => { appended.push(i); } }));
  adapter.enqueueReconcile({
    id: '1',
    before: { price: 20, stock: 5 },
    attemptedAfter: { price: 9.99, stock: 5 },
    unknownAt: 'ts-r12',
  });
  const p = await adapter.get('1');
  assert.equal(p!.price, 9.99);
  assert.deepEqual(appended[0], { reconciledOf: 'ts-r12', status: 'executed' });
});

test('回归 fixture 脱敏自检：fixture 文件不含任何真实 token / shpat_ 前缀', async () => {
  const raw = await readFile(FIXTURES, 'utf-8');
  assert.ok(!/shpat_/.test(raw), 'fixture 绝不含真实 access token');
  assert.ok(!/shpss_|shpca_|client_secret/i.test(raw), 'fixture 绝不含 secret');
});
