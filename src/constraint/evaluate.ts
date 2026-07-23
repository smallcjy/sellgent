import type { BoundedTier, PricingSpec } from './types.js';

/**
 * 声明式约束层——确定性求值器。
 *
 * 为什么签名只含 spec/cost/weight 三个纯数据参数、不接收 stores/env/网络 client/fs handle：
 * spec 来自「用户可编辑的声明式文件」而非代码常量，求值器是这条链路上离「按 spec 算出改价数值」
 * 最近的一环——若它物理上能碰到 store/env/网络/fs，就意味着一条可被声明式配置间接触达的写路径
 * 绕开了 gate 的确认门（护城河邻近风险）。把这里锁成纯算术、零副作用、结构性够不到任何 I/O，
 * 是让「这段代码算出来的数字是否可信」这件事可单测、可静态审查，而不必去追踪运行时行为。
 *
 * 必须是 total function：合法输入（有限、非负的 cost/weight）恒有确定返回值，不允许任何路径
 * 悄悄产出 NaN/undefined——那等于把「内部不确定」伪装成「一个具体价格」，比抛错更危险。
 */

/** 输入超出合法定义域（非有限数或负数）——显式输入非法，不是内部不确定，必须以异常形式暴露。 */
export class InputDomainError extends Error {}

/** 按 minWeight 升序排序（不改动传入数组，防止求值器有隐藏的输入变异副作用）。 */
function sortedTiers(tiers: BoundedTier[]): BoundedTier[] {
  return [...tiers].sort((a, b) => a.minWeight - b.minWeight);
}

/**
 * 找到 weight 落入的分档：区间为 [minWeight, maxWeight)。
 * 找不到（weight 超出所有档的上界）时落最后一档，作为确定性兜底——不抛错，
 * 因为这是「合法输入落在配置未覆盖尾部」，不是「输入非法」。
 */
function pickTier(tiers: BoundedTier[], weight: number): BoundedTier {
  const sorted = sortedTiers(tiers);
  const hit = sorted.find((t) => weight >= t.minWeight && weight < t.maxWeight);
  if (hit) return hit;
  return sorted[sorted.length - 1];
}

/** weight_tier_markup 求值器：cost * (1 + tier.markupRate)，再经 cap/floor 夹紧。 */
export function evaluate(spec: PricingSpec, cost: number, weight: number): number {
  if (!Number.isFinite(cost) || !Number.isFinite(weight) || cost < 0 || weight < 0) {
    throw new InputDomainError(`invalid input: cost=${cost} weight=${weight}`);
  }

  const tier = pickTier(spec.tiers, weight);
  let price = cost * (1 + tier.markupRate);

  if (spec.cap !== undefined) {
    price = Math.min(price, spec.cap);
  }
  if (spec.floor !== undefined) {
    price = Math.max(price, spec.floor);
  }

  return price;
}

/** kind → 求值器分发表。本版只注册一种 kind，先把分发接缝立住供后续扩展。 */
const EVALUATORS: Record<PricingSpec['kind'], (s: PricingSpec, c: number, w: number) => number> = {
  weight_tier_markup: evaluate,
};

export function evaluateSpec(spec: PricingSpec, cost: number, weight: number): number {
  const fn = EVALUATORS[spec.kind];
  if (!fn) throw new Error(`no evaluator for kind: ${spec.kind}`);
  return fn(spec, cost, weight);
}
