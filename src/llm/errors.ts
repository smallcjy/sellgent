import {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
} from 'openai';

/**
 * LLM 错误分类 —— 分类即决定「是否重试 + 给用户什么提示」（需求 §2.3）。
 * 仿 OpenHarness `_translate_error`：状态码硬编码归类，不配置化。
 */
export type LlmErrorKind = 'retryable' | 'auth' | 'invalid_request' | 'unknown';

export interface ClassifiedError {
  kind: LlmErrorKind;
  /** 已脱敏：只取简短描述，绝不含 headers / body / 凭证（NF-3.1）。面向用户，用英文。 */
  message: string;
  /** 从 429 响应头解析的 Retry-After 秒数（若有）。 */
  retryAfterSec?: number;
}

/**
 * 把任意 LLM 请求异常归成四类。
 * - retryable：网络 / 超时 / 429 / 5xx —— 走重试路径。
 * - auth：401 / 403 —— 立即失败，提示检查配置（不无谓重试）。
 * - invalid_request：其余 4xx —— 立即失败。
 * - unknown：无法识别 —— 立即失败，给脱敏后的 message。
 */
export function classifyLlmError(err: unknown): ClassifiedError {
  // 网络 / 超时（openai SDK：APIConnectionError / APIConnectionTimeoutError）。
  if (
    err instanceof APIConnectionTimeoutError ||
    err instanceof APIConnectionError
  ) {
    return { kind: 'retryable', message: 'Network or timeout error' };
  }

  const status = getStatus(err);
  if (status === 429) {
    return {
      kind: 'retryable',
      message: 'Rate limited (429)',
      retryAfterSec: parseRetryAfter(err),
    };
  }
  if (status != null && status >= 500) {
    return { kind: 'retryable', message: `Server error (${status})` };
  }
  if (status === 401 || status === 403) {
    return {
      kind: 'auth',
      message: `Authentication failed (${status}); check API key / base_url config`,
    };
  }
  if (status != null && status >= 400) {
    return { kind: 'invalid_request', message: `Invalid request (${status})` };
  }

  return { kind: 'unknown', message: safeMessage(err) };
}

/** 从异常中取 HTTP 状态码（openai SDK 用 `status`，部分实现用 `statusCode`）。 */
function getStatus(err: unknown): number | undefined {
  if (err instanceof APIError && typeof err.status === 'number') {
    return err.status;
  }
  const s = (err as { status?: unknown; statusCode?: unknown } | null)?.status;
  const sc = (err as { statusCode?: unknown } | null)?.statusCode;
  if (typeof s === 'number') return s;
  if (typeof sc === 'number') return sc;
  return undefined;
}

/**
 * 只取 error 的 message 字段做脱敏摘要 —— 绝不序列化整个 error 对象 /
 * 请求头 / body，防止 Authorization 头里的凭证泄露（NF-3.1）。
 */
export function safeMessage(err: unknown): string {
  if (err instanceof Error && typeof err.message === 'string') {
    return err.message;
  }
  if (typeof err === 'string') return err;
  return 'Unknown error';
}

/** 解析 429 响应的 Retry-After 头（秒）。无法解析返回 undefined。 */
export function parseRetryAfter(err: unknown): number | undefined {
  // openai APIError.headers 是 Record<string, string | null | undefined>。
  const headers = (err as { headers?: Record<string, unknown> } | null)?.headers;
  const raw = headers?.['retry-after'] ?? headers?.['Retry-After'];
  if (typeof raw !== 'string') return undefined;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) return secs;
  return undefined;
}
