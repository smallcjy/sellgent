import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gqlPost, type FetchFn } from './graphqlClient.js';

/**
 * 薄 GraphQL 客户端测（v0.2.1，验收 16）：注入 stub fetch，无真实网络。
 * 覆盖：JSON 编码正确、token 入头不入 body、状态码 / body 透传、超时 / 网络错上抛。
 */

const TOKEN = 'shpat_super_secret_token';
const URL = 'https://demo.myshopify.com/admin/api/2026-04/graphql.json';

/** 录每次调用的 stub fetch；返回固定响应或抛错。 */
function recordingFetch(
  resp: { status: number; body: string } | (() => never),
): { fetchFn: FetchFn; calls: Array<{ url: string; init: RequestInit }> } {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (typeof resp === 'function') return resp();
    return { status: resp.status, text: async () => resp.body } as Response;
  }) as unknown as FetchFn;
  return { fetchFn, calls };
}

test('gqlPost：JSON 编码 {query, variables}，Content-Type application/json', async () => {
  const { fetchFn, calls } = recordingFetch({ status: 200, body: '{"data":{}}' });
  await gqlPost(
    URL,
    { query: 'query($id: ID!){ product(id:$id){ id } }', variables: { id: 'gid://shopify/Product/1' } },
    { token: TOKEN, timeoutMs: 1000, fetchFn },
  );
  assert.equal(calls.length, 1);
  const init = calls[0].init;
  assert.equal((init.headers as Record<string, string>)['Content-Type'], 'application/json');
  const parsed = JSON.parse(String(init.body));
  assert.equal(parsed.query, 'query($id: ID!){ product(id:$id){ id } }');
  assert.deepEqual(parsed.variables, { id: 'gid://shopify/Product/1' });
});

test('gqlPost：token 进 X-Shopify-Access-Token 头，绝不进 body（NF-3.1）', async () => {
  const { fetchFn, calls } = recordingFetch({ status: 200, body: '{"data":{}}' });
  await gqlPost(URL, { query: 'q', variables: { x: 1 } }, { token: TOKEN, timeoutMs: 1000, fetchFn });
  const init = calls[0].init;
  assert.equal((init.headers as Record<string, string>)['X-Shopify-Access-Token'], TOKEN);
  // token 绝不出现在请求 body 里。
  assert.ok(!String(init.body).includes(TOKEN));
});

test('gqlPost：状态码与 body 原样透传（本层不解析）', async () => {
  const { fetchFn } = recordingFetch({ status: 401, body: '{"errors":[{"message":"denied"}]}' });
  const res = await gqlPost(URL, { query: 'q' }, { token: TOKEN, timeoutMs: 1000, fetchFn });
  assert.equal(res.status, 401);
  assert.equal(res.body, '{"errors":[{"message":"denied"}]}');
});

test('gqlPost：网络错 / 超时上抛（由上层 catch）', async () => {
  const { fetchFn } = recordingFetch(() => {
    throw new TypeError('fetch failed');
  });
  await assert.rejects(() => gqlPost(URL, { query: 'q' }, { token: TOKEN, timeoutMs: 1000, fetchFn }));
});

test('gqlPost：超时触发 AbortSignal（极短 timeout + 永挂 fetch）', async () => {
  // fetch 永不 resolve，但会收到 signal；超时后 signal abort，断言 signal 被传入且会触发。
  const fetchFn = (async (_url: string, init: RequestInit) => {
    return await new Promise<Response>((_resolve, reject) => {
      const signal = init.signal as AbortSignal;
      if (signal.aborted) return reject(new DOMException('aborted', 'AbortError'));
      signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
  }) as unknown as FetchFn;
  await assert.rejects(
    () => gqlPost(URL, { query: 'q' }, { token: TOKEN, timeoutMs: 10, fetchFn }),
    (err: Error) => err.name === 'AbortError' || /abort/i.test(err.message),
  );
});
