import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
} from 'openai';
import { classifyLlmError, safeMessage, parseRetryAfter } from './errors.js';

/** 构造一个带 status / headers 的假 APIError（不发真实请求）。 */
function fakeApiError(
  status: number,
  headers: Record<string, string> = {},
  message = `HTTP ${status}`,
): APIError {
  return new APIError(status, undefined, message, headers);
}

test('网络错误归为 retryable', () => {
  const e = new APIConnectionError({ message: 'socket hang up' });
  const c = classifyLlmError(e);
  assert.equal(c.kind, 'retryable');
});

test('超时归为 retryable', () => {
  const e = new APIConnectionTimeoutError({ message: 'timed out' });
  assert.equal(classifyLlmError(e).kind, 'retryable');
});

test('429 归为 retryable 并解析 Retry-After', () => {
  const c = classifyLlmError(fakeApiError(429, { 'retry-after': '7' }));
  assert.equal(c.kind, 'retryable');
  assert.equal(c.retryAfterSec, 7);
});

test('5xx 归为 retryable', () => {
  assert.equal(classifyLlmError(fakeApiError(500)).kind, 'retryable');
  assert.equal(classifyLlmError(fakeApiError(503)).kind, 'retryable');
});

test('401 / 403 归为 auth', () => {
  assert.equal(classifyLlmError(fakeApiError(401)).kind, 'auth');
  assert.equal(classifyLlmError(fakeApiError(403)).kind, 'auth');
});

test('其余 4xx 归为 invalid_request', () => {
  assert.equal(classifyLlmError(fakeApiError(400)).kind, 'invalid_request');
  assert.equal(classifyLlmError(fakeApiError(404)).kind, 'invalid_request');
  assert.equal(classifyLlmError(fakeApiError(422)).kind, 'invalid_request');
});

test('未知错误归为 unknown', () => {
  assert.equal(classifyLlmError(new Error('boom')).kind, 'unknown');
  assert.equal(classifyLlmError('weird').kind, 'unknown');
});

test('脱敏：message 不含凭证（不序列化 headers/body）', () => {
  // 即使 error 上挂了带 Authorization 的 headers，分类结果的 message 也不含它。
  const e = fakeApiError(
    500,
    { authorization: 'Bearer sk-secret-key-123' },
    'Server error',
  );
  const c = classifyLlmError(e);
  assert.ok(!c.message.includes('sk-secret-key-123'));
  assert.ok(!c.message.toLowerCase().includes('authorization'));
});

test('safeMessage 只取 message，不暴露对象细节', () => {
  const e = new Error('plain message');
  (e as unknown as { apiKey: string }).apiKey = 'sk-leak';
  const m = safeMessage(e);
  assert.equal(m, 'plain message');
  assert.ok(!m.includes('sk-leak'));
});

test('parseRetryAfter：非法值返回 undefined', () => {
  assert.equal(parseRetryAfter(fakeApiError(429, { 'retry-after': 'soon' })), undefined);
  assert.equal(parseRetryAfter(fakeApiError(429, {})), undefined);
  assert.equal(parseRetryAfter(fakeApiError(429, { 'retry-after': '3' })), 3);
});
