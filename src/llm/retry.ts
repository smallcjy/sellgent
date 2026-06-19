import { classifyLlmError } from './errors.js';

/** 重试参数（全走配置，见 config.ts）。 */
export interface RetryConfig {
  /** 最大重试次数（不含首次尝试）。默认 3。 */
  maxRetries: number;
  /** 退避基数（毫秒）。默认 1000。 */
  baseDelayMs: number;
  /** 退避上限（毫秒）。默认 30000。 */
  maxDelayMs: number;
}

/** 每次重试前回调给 UI 的进度信息（NF-4.1，用户能看到正在重试）。 */
export interface RetryInfo {
  /** 当前是第几次重试（从 1 计）。 */
  attempt: number;
  /** 最大重试次数。 */
  max: number;
  /** 本次退避等待毫秒。 */
  delayMs: number;
  /** 触发重试的脱敏原因（英文，不含凭证）。 */
  reason: string;
}

/**
 * 退避延迟：指数 + ±25% jitter + 上限；Retry-After 头优先。
 * 仿 claude-code `withRetry.ts` 的退避形（三样本收敛的标准形）。
 * @param attempt 第几次重试（从 1 计）。
 */
export function getRetryDelay(
  attempt: number,
  cfg: RetryConfig,
  retryAfterSec?: number,
): number {
  if (retryAfterSec != null) {
    return Math.min(retryAfterSec * 1000, cfg.maxDelayMs);
  }
  const base = Math.min(cfg.baseDelayMs * 2 ** (attempt - 1), cfg.maxDelayMs);
  return base + Math.random() * 0.25 * base;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 包裹一次 LLM 请求做有界重试。onRetry 在每次重试前触发（进度可见，NF-4.1）。
 *
 * 重要：fn 只能是 LLM 请求 —— 绝不在此包裹工具执行（NF-1.1）。重试耗尽或
 * 遇到不可重试错误即上抛，由上层 catch 安全终止本轮（失败安全延续 NF-1.3）。
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  cfg: RetryConfig,
  onRetry?: (info: RetryInfo) => void,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const cls = classifyLlmError(err);
      // 不可重试 / 已超出重试上限 → 上抛原始错误。
      if (cls.kind !== 'retryable' || attempt > cfg.maxRetries) {
        throw err;
      }
      const delayMs = getRetryDelay(attempt, cfg, cls.retryAfterSec);
      onRetry?.({ attempt, max: cfg.maxRetries, delayMs, reason: cls.message });
      await sleep(delayMs);
    }
  }
}
