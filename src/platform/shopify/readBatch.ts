import type { Product } from '../../domain/product.js';
import type { CostThrottle } from './costThrottle.js';
import type { ThrottleStatus } from './cost.js';

/**
 * 只读批动态并发池（v0.2.2，§4.4 / NF-4.1 / 验收 11）—— 消化降级 #22 的 Shopify 版。
 *
 * 批量读指定 ids（list({ ids })）时，并发度按桶水位动态选：水位足→高并发、紧→收敛、
 * 很紧 / 无认知→串行。自研「完成即补位」并发池（仿 v0.0.3 调研的 claude-code all() 形态），
 * 用 Promise + 索引游标实现，不引信号量 / p-limit / 队列库（NF-7.2，内置 Promise 够用）。
 *
 * 只读安全：重发无副作用，节流 / 背压只施此处（不变量 1）；写批仍走 executeWriteBatch 严格串行。
 */

export interface ReadBatchOptions {
  maxConcurrency: number; // 上限（Config 注入，缺省 3；缺失兜底 1）
}

/**
 * 据桶水位选并发度（确定性策略，NF-4.1）：水位足→上限、偏紧→收敛一半、很紧 / 无认知→串行 1。
 */
export function pickConcurrency(state: ThrottleStatus | null, max: number): number {
  const cap = Math.max(1, Math.floor(max)); // 上限至少 1（缺省 / 非法兜底）
  if (!state || state.maximumAvailable <= 0) return 1; // 无认知 → 最保守（NF-3.5 降级）
  const ratio = state.currentlyAvailable / state.maximumAvailable;
  if (ratio >= 0.5) return cap; // 水位充足 → 拉满
  if (ratio >= 0.2) return Math.max(1, Math.ceil(cap / 2)); // 偏紧 → 收敛一半
  return 1; // 很紧 → 串行（命中 THROTTLED 时本就被 backoffFor 背压）
}

/**
 * 批量读指定 ids（NF-4.1）：自研动态补位并发池 —— 完成一个补一个，并发度据桶水位动态选。
 * fetchOne 单项失败被隔离（记 null 不中断整批，沿用 v0.0.3 失败隔离），结果按 id 顺序对齐后
 * 剔除缺失项（不杜撰，NF-2.4）。fetchOne 内部已含 throttle.acquire/observe（适配器闭包）。
 */
export async function runReadBatch(
  ids: string[],
  fetchOne: (id: string) => Promise<Product | null>,
  throttle: CostThrottle,
  opts: ReadBatchOptions,
): Promise<Product[]> {
  const results: (Product | null)[] = new Array(ids.length).fill(null);
  let next = 0; // 下一个待领取索引（单线程事件循环，next++ 无锁安全）

  async function worker(): Promise<void> {
    while (next < ids.length) {
      const i = next++; // 领取下一个索引
      try {
        results[i] = await fetchOne(ids[i]); // fetchOne 内做 acquire/observe + THROTTLED 重试
      } catch {
        results[i] = null; // 单项失败隔离 → null（不中断整批，NF-3 失败隔离）
      }
    }
  }

  // 起始并发度据当前水位选；worker 完成即从 next 补位，达成「动态补位池」。
  const concurrency = pickConcurrency(throttle.snapshot, opts.maxConcurrency);
  await Promise.all(
    Array.from({ length: Math.min(concurrency, ids.length || 1) }, () => worker()),
  );
  return results.filter((p): p is Product => p != null); // 缺失 / 失败项安全剔除
}
