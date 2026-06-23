import { test } from 'node:test';
import assert from 'node:assert/strict';
import { postForm, type FetchFn } from './client.js';

/**
 * 薄 HTTP 客户端单测（验收 2 / 7 / 10）：注入 stub fetch，无真实网络。
 * 覆盖：form-urlencoded 编码正确、超时触发 AbortError、网络错误上抛、
 * 外部 signal 与超时经 AbortSignal.any 合并。
 */

/** 一个把入参录下来、返回固定响应的 stub fetch。 */
function stubFetch(
  onCall: (url: string, init: RequestInit) => void,
  resp: { status: number; body: string },
): FetchFn {
  return (async (url: string, init: RequestInit) => {
    onCall(url, init);
    return {
      status: resp.status,
      text: async () => resp.body,
    } as Response;
  }) as unknown as FetchFn;
}

test('postForm：fields 编码为 form-urlencoded body', async () => {
  let captured: { url?: string; init?: RequestInit } = {};
  const fetchFn = stubFetch(
    (url, init) => {
      captured = { url, init };
    },
    { status: 200, body: '{"code":0}' },
  );
  const res = await postForm(
    'https://erp.example.com/api',
    { a: '1', b: 'x y', _sign: 'ABC' },
    { timeoutMs: 1000, fetchFn },
  );
  assert.equal(res.status, 200);
  assert.equal(res.body, '{"code":0}');
  assert.equal(captured.url, 'https://erp.example.com/api');
  assert.equal(captured.init?.method, 'POST');
  assert.equal(
    (captured.init?.headers as Record<string, string>)['Content-Type'],
    'application/x-www-form-urlencoded',
  );
  // 空格被编码为 +（URLSearchParams 行为）；键值齐全。
  assert.equal(captured.init?.body, 'a=1&b=x+y&_sign=ABC');
});

test('postForm：透传非 200 状态（本层不抛业务错）', async () => {
  const fetchFn = stubFetch(() => {}, { status: 503, body: 'busy' });
  const res = await postForm('https://x', {}, { timeoutMs: 1000, fetchFn });
  assert.equal(res.status, 503);
  assert.equal(res.body, 'busy');
});

test('postForm：网络错误上抛', async () => {
  const fetchFn = (async () => {
    throw new TypeError('fetch failed');
  }) as unknown as FetchFn;
  await assert.rejects(
    () => postForm('https://x', {}, { timeoutMs: 1000, fetchFn }),
    /fetch failed/,
  );
});

test('postForm：超时触发 AbortError', async () => {
  // fetch 永挂，直到 signal abort 时 reject——模拟真实 fetch 对 AbortSignal 的响应。
  const fetchFn = ((url: string, init: RequestInit) =>
    new Promise((_resolve, reject) => {
      const signal = init.signal as AbortSignal;
      signal.addEventListener('abort', () =>
        reject(new DOMException('Aborted', 'AbortError')),
      );
    })) as unknown as FetchFn;
  await assert.rejects(
    () => postForm('https://x', {}, { timeoutMs: 5, fetchFn }),
    (err: unknown) => (err as { name?: string })?.name === 'AbortError',
  );
});

test('postForm：外部 signal 与超时经 AbortSignal.any 合并（外部取消即中断）', async () => {
  const fetchFn = ((url: string, init: RequestInit) =>
    new Promise((_resolve, reject) => {
      const signal = init.signal as AbortSignal;
      signal.addEventListener('abort', () =>
        reject(new DOMException('Aborted', 'AbortError')),
      );
    })) as unknown as FetchFn;
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 0);
  await assert.rejects(
    () =>
      postForm('https://x', {}, {
        timeoutMs: 60000, // 超时很长，靠外部 signal 触发
        signal: controller.signal,
        fetchFn,
      }),
    (err: unknown) => (err as { name?: string })?.name === 'AbortError',
  );
});
