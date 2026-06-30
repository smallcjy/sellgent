import type { ThrottleStatus } from './cost.js';

/**
 * Shopify cost 漏桶本地节流器（v0.2.2，§4.2 / NF-3.2 / NF-3.3 / NF-3.5 / 验收 8 / 9）。
 *
 * 维护对 Shopify 桶水位的本地估计：发只读请求前 `acquire`（水位不足按 restoreRate 主动等待回填）、
 * 响应后 `observe`（据 extensions.cost.throttleStatus 更新本地认知）、命中顶层 THROTTLED 用
 * `backoffFor` 算回填等待。**只施只读**——写路径（mutate）绝不引用本类（不变量 1 / NF-1.1）。
 *
 * 可注入时钟（fake clock 单测，不真 sleep，NF-6.1）——补 withRetry 的 sleep 不可注入短板。
 * cost 退避独立于 withRetry、不叠加（§10-1）：withRetry 是无状态指数退避、读不到 throttleStatus；
 * cost 退避要「据服务器返回水位算精确等待」，语义不同，故自管。
 */

export interface Clock {
  now(): number; // 毫秒时间戳（fake clock 可控）
  sleep(ms: number): Promise<void>; // 可注入（测试不真等）
}

const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

export interface CostThrottleOptions {
  estimatedPageCost: number; // 单页 / 单请求预估 cost（Config 注入，缺省 50）
  maxBackoffMs: number; // 退避 / 等待上限，防死等（Config 注入，缺省 30_000，不变量 4）
  clock?: Clock; // 测试注入 fake clock
}

/**
 * cost 漏桶本地节流器。本地维护桶水位估计；无 throttleStatus 时退化为
 * 「不主动节流、命中 THROTTLED 才退避」（NF-3.5 安全降级）。
 */
export class CostThrottle {
  private state: ThrottleStatus | null = null; // null = 尚无认知 / cost 字段缺失（安全降级）
  private readonly clock: Clock;

  constructor(private readonly opts: CostThrottleOptions) {
    this.clock = opts.clock ?? realClock;
  }

  /**
   * 发请求前主动节流（NF-3.3）：水位足直接发；不足按 restoreRate 算等待回填后放行。
   * 无认知 / 非法 restoreRate → 直接放行（降级，不主动节流，NF-3.5）。
   */
  async acquire(estimatedCost = this.opts.estimatedPageCost): Promise<void> {
    if (!this.state || this.state.restoreRate <= 0) return; // 无认知 / 非法 restoreRate → 不主动节流
    const deficit = estimatedCost - this.state.currentlyAvailable;
    if (deficit <= 0) return; // 水位足，直接发
    const waitMs = Math.min(
      Math.ceil((deficit / this.state.restoreRate) * 1000), // 回填到够用所需毫秒（restoreRate 单位 /秒）
      this.opts.maxBackoffMs, // 上限防死等
    );
    await this.clock.sleep(waitMs); // 主动背压（只读安全）
    // 等待后乐观推进本地估计（避免连续 acquire 重复全额等待）；下次 observe 会以真实值校准。
    this.state = {
      ...this.state,
      currentlyAvailable: this.state.currentlyAvailable + (waitMs / 1000) * this.state.restoreRate,
    };
  }

  /** 响应后据 throttleStatus 更新本地水位认知（null 不覆盖，保留旧认知 / 降级态，NF-3.5）。 */
  observe(status: ThrottleStatus | null): void {
    if (status) this.state = status;
  }

  /**
   * 命中 THROTTLED：据响应带回的 throttleStatus 算需等待的回填时间后退避（NF-3.2）。
   * 无 status → 用保守兜底等待（封顶 maxBackoffMs，不变量 4）。先 observe 再算。
   */
  async backoffFor(status: ThrottleStatus | null, estimatedCost = this.opts.estimatedPageCost): Promise<void> {
    this.observe(status);
    if (!status || status.restoreRate <= 0) {
      await this.clock.sleep(Math.min(1000, this.opts.maxBackoffMs)); // 无 cost 信息的保守兜底退避
      return;
    }
    const deficit = Math.max(estimatedCost - status.currentlyAvailable, status.restoreRate); // 至少等 1 秒回填量
    const waitMs = Math.min(Math.ceil((deficit / status.restoreRate) * 1000), this.opts.maxBackoffMs);
    await this.clock.sleep(waitMs);
  }

  /** 暴露当前本地水位估计（供动态并发 pickConcurrency 据此选并发度，§4.4）。null = 无认知。 */
  get snapshot(): ThrottleStatus | null {
    return this.state;
  }
}
