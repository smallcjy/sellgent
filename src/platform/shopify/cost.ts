/**
 * Shopify cost 漏桶水位解析（v0.2.2，§4.3 / NF-3.5）—— 确定性纯函数，无网络。
 *
 * 从 GraphQL 响应 body 取 `extensions.cost.throttleStatus` 的三字段
 * （Shopify 文档事实基线，§1.1 已核：`{ maximumAvailable, currentlyAvailable, restoreRate }`，
 * `restoreRate` 单位 = 点/秒）。缺 extensions.cost / 字段非数 / 畸形 JSON → 返回 null（绝不抛、
 * 绝不杜撰，NF-2.4 / NF-3.5）——节流器据 null 退化为「不主动节流、命中 THROTTLED 才退避」。
 * v0.2.1 的 classifyShopify* 不读 cost，本模块独立便于单测「缺字段不崩」。
 */

/** Shopify cost 漏桶水位（来源：usage/rate-limits 官方文档，§1.1 核实）。单位：cost 点 / restoreRate 点每秒。 */
export interface ThrottleStatus {
  maximumAvailable: number; // 桶容量
  currentlyAvailable: number; // 当前可用
  restoreRate: number; // 每秒回填点数
}

/**
 * 从响应 body 解析 throttleStatus（NF-3.5）：缺 extensions.cost / 字段非数 / 畸形 JSON → null。
 * 绝不抛——读路径据 null 降级为「不主动节流」（不崩，安全态，沿用 v0.2.1 NF-2.4 缺字段降级范式）。
 */
export function parseCost(body: string): ThrottleStatus | null {
  let json: any;
  try {
    json = JSON.parse(body);
  } catch {
    return null; // 畸形 JSON → null（不主动节流）
  }
  const ts = json?.extensions?.cost?.throttleStatus;
  if (ts == null || typeof ts !== 'object') return null;
  const max = num(ts.maximumAvailable);
  const cur = num(ts.currentlyAvailable);
  const rate = num(ts.restoreRate);
  if (max == null || cur == null || rate == null) return null; // 任一字段缺失 / 非数 → 整体降级 null（不半解析）
  return { maximumAvailable: max, currentlyAvailable: cur, restoreRate: rate };
}

/** 数值校验：有限数才接受，其余（含 NaN / Infinity / 非数）→ null。 */
function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
