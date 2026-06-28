import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchShopifyToken, hasScope } from './token.js';
import type { FetchFn } from './graphqlClient.js';

/**
 * client_credentials token 获取单测（stub fetch，不打真实网络）—— 验证 form 编码、脱敏、解析三态。
 * 重点：client_secret 只进 body、access_token 只进返回值，错误文案绝不含 secret / token（NF-3.1）。
 */

/** 造一个记录调用入参并返回指定响应的 fetch stub。 */
function stubFetch(
  response: { ok: boolean; status: number; body: string },
  capture?: { url?: string; body?: string; contentType?: string },
): FetchFn {
  return (async (url: string, init: any) => {
    if (capture) {
      capture.url = url;
      capture.body = init?.body instanceof URLSearchParams ? init.body.toString() : String(init?.body);
      capture.contentType = init?.headers?.['Content-Type'];
    }
    return {
      ok: response.ok,
      status: response.status,
      text: async () => response.body,
    } as Response;
  }) as unknown as FetchFn;
}

test('fetchShopifyToken：form-urlencoded {grant_type, client_id, client_secret}', async () => {
  const cap: { url?: string; body?: string; contentType?: string } = {};
  await fetchShopifyToken({
    shop: 'agent-dev-001.myshopify.com',
    clientId: 'id-123',
    clientSecret: 'secret-abc',
    fetchFn: stubFetch({ ok: true, status: 200, body: '{"access_token":"shpua_x","scope":"read_products","expires_in":86399}' }, cap),
  });
  assert.equal(cap.url, 'https://agent-dev-001.myshopify.com/admin/oauth/access_token');
  assert.equal(cap.contentType, 'application/x-www-form-urlencoded');
  assert.match(cap.body!, /grant_type=client_credentials/);
  assert.match(cap.body!, /client_id=id-123/);
  assert.match(cap.body!, /client_secret=secret-abc/);
});

test('fetchShopifyToken：成功解析 access_token / scope / expires_in', async () => {
  const r = await fetchShopifyToken({
    shop: 's.myshopify.com',
    clientId: 'i',
    clientSecret: 's',
    fetchFn: stubFetch({ ok: true, status: 200, body: '{"access_token":"shpua_tok","scope":"read_products write_products","expires_in":86399}' }),
  });
  assert.equal(r.accessToken, 'shpua_tok');
  assert.equal(r.scope, 'read_products write_products');
  assert.equal(r.expiresIn, 86399);
});

test('fetchShopifyToken：HTTP 非 2xx → 脱敏错误，不回显 body/secret（NF-3.1）', async () => {
  await assert.rejects(
    () =>
      fetchShopifyToken({
        shop: 's.myshopify.com',
        clientId: 'i',
        clientSecret: 'super-secret-value',
        fetchFn: stubFetch({ ok: false, status: 401, body: '{"error":"invalid_client","detail":"super-secret-value leaked"}' }),
      }),
    (e: Error) => {
      assert.match(e.message, /HTTP 401/);
      assert.doesNotMatch(e.message, /super-secret-value/); // 绝不回显 secret/body
      return true;
    },
  );
});

test('fetchShopifyToken：响应缺 access_token → 抛错（不乐观当成功）', async () => {
  await assert.rejects(
    () =>
      fetchShopifyToken({
        shop: 's.myshopify.com',
        clientId: 'i',
        clientSecret: 's',
        fetchFn: stubFetch({ ok: true, status: 200, body: '{"scope":"read_products"}' }),
      }),
    /missing access_token/,
  );
});

test('fetchShopifyToken：畸形 JSON → 脱敏错误', async () => {
  await assert.rejects(
    () =>
      fetchShopifyToken({
        shop: 's.myshopify.com',
        clientId: 'i',
        clientSecret: 's',
        fetchFn: stubFetch({ ok: true, status: 200, body: 'not json' }),
      }),
    /not valid JSON/,
  );
});

test('fetchShopifyToken：网络错 / 超时 → 脱敏错误，不透出底层对象（NF-3.1）', async () => {
  const throwingFetch = (async () => {
    throw new TypeError('fetch failed: connect ECONNREFUSED https://...secret...');
  }) as unknown as FetchFn;
  await assert.rejects(
    () => fetchShopifyToken({ shop: 's.myshopify.com', clientId: 'i', clientSecret: 's', fetchFn: throwingFetch }),
    (e: Error) => {
      assert.match(e.message, /network\/timeout/);
      assert.doesNotMatch(e.message, /ECONNREFUSED|secret/);
      return true;
    },
  );
});

test('hasScope：空格分隔精确匹配，避免前缀误配', () => {
  assert.equal(hasScope('read_products write_products', 'read_products'), true);
  assert.equal(hasScope('read_products', 'write_products'), false);
  assert.equal(hasScope('read_product_listings', 'read_products'), false); // 不被前缀误命中
  assert.equal(hasScope('', 'read_products'), false);
});
