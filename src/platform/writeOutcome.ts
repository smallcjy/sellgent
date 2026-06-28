/**
 * 写落地三态 + 未知态异常 —— 平台无关概念（v0.2.1 从 hupun/errors.ts 上移）。
 *
 * 万里牛 / Shopify 共用：三态（executed / failed / unknown）描述「确认后的真实写到底有没有生效」，
 * 与具体平台协议无关。从 hupun/errors.ts 搬到此中性位置，让 shopify 目录不必依赖 hupun 目录
 * （shopify 不应编译期耦合另一个平台的实现，实现计划 §4.1 / 不变量 7）。
 *
 * hupun/errors.ts 改为从此 re-export，既有 import 行为零变（不变量 7）。
 */

/**
 * 写未知态专用异常（超时 / 网络断 / 响应畸形）。
 *
 * performWrite / applyRollback 据 `instanceof UnknownWriteError` 把结果记为 unknown
 * （不变量 3）——超时 / 网络断意味着「写已发出但响应未达」，可能已生效，绝不能当成功
 * （before/after 会错）、也绝不能当失败（用户会重下指令造成重复改）。
 */
export class UnknownWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnknownWriteError';
  }
}

/**
 * 写落地三态（平台无关，沿用 v0.1.2 §2.6 定义）。failed / unknown 带脱敏 reason。
 * - executed：真实生效。
 * - failed：明确未生效（业务拒绝 / 鉴权 / 参数 / 限流）——写不盲目重试。
 * - unknown：无法确认是否生效（200 但响应畸形等）——保守暴露不确定性。
 */
export type WriteOutcome =
  | { status: 'executed' }
  | { status: 'failed'; reason: string }
  | { status: 'unknown'; reason: string };
