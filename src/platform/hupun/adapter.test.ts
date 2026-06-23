import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HupunAdapter, type HupunAdapterOptions } from './adapter.js';
import type { FetchFn } from '../http/client.js';

/**
 * HupunAdapter 集成测（验收 2 / 4 / 5 / 7 / 9）：注入 stub fetch，无真实网络。
 * 覆盖：get 成功映射 / 空集 null / 各失败分类降级；写方法抛「v0.1.2」错且零写 HTTP；
 * reset 抛错；凭证不入任何抛出的错误 / 传给 fetch 的 body。
 */

const SECRET = 'super-secret-xyz';

function makeOpts(fetchFn: FetchFn, over: Partial<HupunAdapterOptions> = {}): HupunAdapterOptions {
  return {
    appKey: 'app123',
    secret: SECRET,
    baseURL: 'https://erp.example.com/api',
    timeoutMs: 1000,
    // 退避数值极小，测试不空等。
    retry: { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 5 },
    fetchFn,
    ...over,
  };
}

/** 返回固定响应、并把每次调用录到 calls 的 stub fetch。 */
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

test('get：成功路径映射为 Product', async () => {
  const raw = {
    item_code: 'SKU-1',
    goods_name: '红色 T恤',
    sale_price: '99.5',
    stock: '12',
  };
  const { fetchFn } = recordingFetch([
    { status: 200, body: JSON.stringify({ code: 0, data: { data: [raw] } }) },
  ]);
  const adapter = new HupunAdapter(makeOpts(fetchFn));
  const p = await adapter.get('SKU-1');
  assert.deepEqual(p, { id: 'SKU-1', title: '红色 T恤', price: 99.5, stock: 12 });
});

test('get：空集返回 null（安全态）', async () => {
  const { fetchFn } = recordingFetch([
    { status: 200, body: JSON.stringify({ code: 0, data: { data: [] } }) },
  ]);
  const adapter = new HupunAdapter(makeOpts(fetchFn));
  assert.equal(await adapter.get('SKU-X'), null);
});

test('get：缺字段安全降级（不抛，数值填 0 / 标题空串）', async () => {
  const { fetchFn } = recordingFetch([
    { status: 200, body: JSON.stringify({ code: 0, data: { data: [{ item_code: 'SKU-2' }] } }) },
  ]);
  const adapter = new HupunAdapter(makeOpts(fetchFn));
  const p = await adapter.get('SKU-2');
  assert.deepEqual(p, { id: 'SKU-2', title: '', price: 0, stock: 0 });
});

test('get：5xx 走退避重试，耗尽后上抛', async () => {
  const { fetchFn, calls } = recordingFetch([{ status: 500, body: 'err' }]);
  const adapter = new HupunAdapter(makeOpts(fetchFn));
  await assert.rejects(() => adapter.get('SKU-1'));
  // 首次 + maxRetries(2) 次重试 = 3 次调用。
  assert.equal(calls.length, 3);
});

test('get：408 鉴权立即失败，不重试', async () => {
  const { fetchFn, calls } = recordingFetch([{ status: 408, body: 'no' }]);
  const adapter = new HupunAdapter(makeOpts(fetchFn));
  await assert.rejects(() => adapter.get('SKU-1'));
  assert.equal(calls.length, 1); // 不重试
});

test('get：406 参数类立即失败，不重试', async () => {
  const { fetchFn, calls } = recordingFetch([{ status: 406, body: 'bad' }]);
  const adapter = new HupunAdapter(makeOpts(fetchFn));
  await assert.rejects(() => adapter.get('SKU-1'));
  assert.equal(calls.length, 1);
});

test('get：801 限流折叠为可重试，走退避', async () => {
  const { fetchFn, calls } = recordingFetch([{ status: 801, body: 'limited' }]);
  const adapter = new HupunAdapter(makeOpts(fetchFn));
  await assert.rejects(() => adapter.get('SKU-1'));
  assert.equal(calls.length, 3); // 重试
});

test('get：code!=0 业务拒绝立即失败', async () => {
  const { fetchFn, calls } = recordingFetch([
    { status: 200, body: JSON.stringify({ code: 1401, msg: 'rejected' }) },
  ]);
  const adapter = new HupunAdapter(makeOpts(fetchFn));
  await assert.rejects(() => adapter.get('SKU-1'));
  assert.equal(calls.length, 1); // unknown → 不重试
});

test('get：网络错误走退避', async () => {
  const throwNet = () => {
    throw new TypeError('fetch failed');
  };
  const { fetchFn, calls } = recordingFetch([throwNet]);
  const adapter = new HupunAdapter(makeOpts(fetchFn));
  await assert.rejects(() => adapter.get('SKU-1'));
  assert.equal(calls.length, 3); // retryable
});

test('get：响应畸形（非 JSON）抛错被上层兜', async () => {
  const { fetchFn } = recordingFetch([{ status: 200, body: 'not-json{' }]);
  const adapter = new HupunAdapter(makeOpts(fetchFn));
  await assert.rejects(() => adapter.get('SKU-1'));
});

// ── 红线：本版无任何真实写（验收 5 / NF-1.1）──

test('写方法抛「v0.1.2」错，且零写 HTTP', async () => {
  const { fetchFn, calls } = recordingFetch([{ status: 200, body: '{}' }]);
  // 经 ProductStore 契约调用（写方法带参数签名），断言一律抛错。
  const adapter: import('../../domain/productStore.js').ProductStore =
    new HupunAdapter(makeOpts(fetchFn));
  await assert.rejects(() => adapter.setPrice('SKU-1', 10), /v0\.1\.2/);
  await assert.rejects(() => adapter.setStock('SKU-1', 10), /v0\.1\.2/);
  await assert.rejects(() => adapter.adjustStock('SKU-1', -1), /v0\.1\.2/);
  await assert.rejects(() => adapter.reset(), /v0\.1\.2/);
  // 真实 ERP 侧零写请求：stub fetch 一次都不该被调用。
  assert.equal(calls.length, 0);
});

// ── 红线：凭证不泄露（验收 9 / NF-1.4 / 3.1）──

test('凭证不入抛出的错误，也不进 fetch 的可见 body（除签名摘要外）', async () => {
  const { fetchFn, calls } = recordingFetch([{ status: 500, body: 'err' }]);
  const adapter = new HupunAdapter(makeOpts(fetchFn));
  let caught: unknown;
  try {
    await adapter.get('SKU-1');
  } catch (e) {
    caught = e;
  }
  // 抛出的错误对象（message + 全序列化）不含 Secret 明文。
  assert.ok(!String((caught as Error).message).includes(SECRET));
  assert.ok(!JSON.stringify(caught, Object.getOwnPropertyNames(caught)).includes(SECRET));
  // 发给 ERP 的 form body 不含 Secret 明文（Secret 只参与 MD5，不作为字段传输）。
  for (const c of calls) {
    assert.ok(!c.body.includes(SECRET), `Secret leaked in request body: ${c.body}`);
  }
});

test('成功路径的请求 body 含签名字段但不含 Secret', async () => {
  const { fetchFn, calls } = recordingFetch([
    { status: 200, body: JSON.stringify({ code: 0, data: { data: [] } }) },
  ]);
  const adapter = new HupunAdapter(makeOpts(fetchFn));
  await adapter.get('SKU-1');
  const body = calls[0].body;
  assert.match(body, /_sign=/); // 带签名
  assert.match(body, /_app=app123/);
  assert.match(body, /item_code=SKU-1/);
  assert.ok(!body.includes(SECRET)); // Secret 不出现在传输 body
});
