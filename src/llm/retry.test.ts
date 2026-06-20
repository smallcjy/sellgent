import { test } from 'node:test';
import assert from 'node:assert/strict';
import { APIError, APIConnectionTimeoutError } from 'openai';
import { getRetryDelay, withRetry, type RetryConfig, type RetryInfo } from './retry.js';

const cfg: RetryConfig = { maxRetries: 3, baseDelayMs: 1000, maxDelayMs: 30000 };

function fakeApiError(status: number, headers: Record<string, string> = {}): APIError {
  return new APIError(status, undefined, `HTTP ${status}`, headers);
}

test('getRetryDelay：指数增长', () => {
  // jitter 在 [base, 1.25×base]，故下界即 base。
  assert.ok(getRetryDelay(1, cfg) >= 1000 && getRetryDelay(1, cfg) <= 1250);
  assert.ok(getRetryDelay(2, cfg) >= 2000 && getRetryDelay(2, cfg) <= 2500);
  assert.ok(getRetryDelay(3, cfg) >= 4000 && getRetryDelay(3, cfg) <= 5000);
});

test('getRetryDelay：不超过 maxDelay', () => {
  // attempt 大到指数会爆表，base 被钳在 maxDelay，jitter 也以 maxDelay 为基。
  const d = getRetryDelay(20, cfg);
  assert.ok(d >= 30000 && d <= 30000 * 1.25);
});

test('getRetryDelay：Retry-After 优先（并受 maxDelay 钳制）', () => {
  assert.equal(getRetryDelay(1, cfg, 5), 5000);
  assert.equal(getRetryDelay(1, cfg, 999), 30000); // 钳到上限
});

test('withRetry：第 N 次成功', async () => {
  let calls = 0;
  const result = await withRetry(
    async () => {
      calls++;
      if (calls < 3) throw fakeApiError(503);
      return 'ok';
    },
    cfg,
  );
  assert.equal(result, 'ok');
  assert.equal(calls, 3); // 失败2次 + 成功1次
});

test('withRetry：持续可重试错误，耗尽上限后上抛', async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      withRetry(
        async () => {
          calls++;
          throw fakeApiError(500);
        },
        cfg,
      ),
    /HTTP 500/,
  );
  // 首次 + maxRetries 次重试 = 1 + 3 = 4 次调用。
  assert.equal(calls, 4);
});

test('withRetry：不可重试错误立即上抛，不重试', async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      withRetry(
        async () => {
          calls++;
          throw fakeApiError(401);
        },
        cfg,
      ),
    /HTTP 401/,
  );
  assert.equal(calls, 1); // 不重试
});

test('withRetry：onRetry 调用次数等于实际重试次数', async () => {
  const infos: RetryInfo[] = [];
  let calls = 0;
  await withRetry(
    async () => {
      calls++;
      if (calls < 3) throw fakeApiError(429, { 'retry-after': '0' });
      return 'done';
    },
    cfg,
    (info) => infos.push(info),
  );
  assert.equal(infos.length, 2); // 重试了 2 次
  assert.equal(infos[0].attempt, 1);
  assert.equal(infos[1].attempt, 2);
  assert.equal(infos[0].max, 3);
});

test('withRetry：超时（APIConnectionTimeoutError）走重试', async () => {
  let calls = 0;
  const r = await withRetry(
    async () => {
      calls++;
      if (calls < 2) throw new APIConnectionTimeoutError({ message: 'timeout' });
      return 'recovered';
    },
    cfg,
  );
  assert.equal(r, 'recovered');
  assert.equal(calls, 2);
});

// ── v0.0.5 取消不重试（NF-2.2，实现计划 §4.2）──

const FAST: RetryConfig = { maxRetries: 3, baseDelayMs: 1, maxDelayMs: 5 };

test('withRetry：signal 已 aborted → 不发请求即抛 AbortError', async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  await assert.rejects(
    () =>
      withRetry(
        async () => {
          calls++;
          return 'ok';
        },
        FAST,
        undefined,
        controller.signal,
      ),
    (err: unknown) => (err as { name?: string })?.name === 'AbortError',
  );
  assert.equal(calls, 0); // 已取消 → fn 根本不被调用
});

test('withRetry：fn 抛 AbortError → 不当可重试，立即上抛', async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      withRetry(
        async () => {
          calls++;
          throw new DOMException('Aborted', 'AbortError');
        },
        FAST,
      ),
    (err: unknown) => (err as { name?: string })?.name === 'AbortError',
  );
  assert.equal(calls, 1); // 取消不重试
});

test('withRetry：退避期间取消 → 下一轮 attempt 开头查 aborted 停重试', async () => {
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(
    () =>
      withRetry(
        async () => {
          calls++;
          // 第一次失败（可重试），触发退避；退避中取消。
          if (calls === 1) {
            setTimeout(() => controller.abort(), 0);
            throw fakeApiError(503);
          }
          return 'ok';
        },
        FAST,
        undefined,
        controller.signal,
      ),
    (err: unknown) => (err as { name?: string })?.name === 'AbortError',
  );
  // 第一次尝试失败后退避，第二轮开头查 aborted → 不再调用 fn。
  assert.equal(calls, 1);
});
