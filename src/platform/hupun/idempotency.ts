import { createHash } from 'node:crypto';

/**
 * 幂等键派生（v0.1.2，实现计划 §4.1）—— 纯函数，防确认后重复写。
 *
 * 真实写引入「确认后网络抖动 / 进程重试可能让同一笔写提交两次」的新风险（Mock 世界不存在）。
 * 为每笔真实写确定性派生幂等键，使「同一笔已确认的写」重发时键相同，ERP 侧（或适配器近似）
 * 可识别为同一请求而不重复执行（NF-1.3）。
 *
 * 由「商品 id + 操作类型 + 目标值」派生——
 * 同一笔已确认写（同商品、同操作、同目标值）重发时键恒相同 → ERP 侧识别为同一请求。
 * 纯函数、无 IO、不含 Secret（不变量 4 / NF-1.7）；可单测对拍。
 *
 * 不含时间戳 / 随机数：幂等键的语义是「这一笔逻辑写的身份」，时间会破坏「重发同键」。
 * 若同商品先降价到 25、又降价到 25（两笔独立意图），二者目标值相同 → 键相同——
 * 这是预期的：第二笔是「把价设成 25」，与第一笔结果等价，ERP 幂等去重不造成数据错误
 * （绝对设值天然幂等于「结果」，spec §2.5 / NF-7.1）。
 *
 * 幂等是「防重复」不是「保证送达」：幂等键解决「同一笔写发两次只生效一次」；
 * 「写到底送达没有」是 unknown 态的职责（实现计划 §4.4）。
 */
export function deriveIdempotencyKey(
  productId: string,
  op: 'price' | 'stock',
  targetValue: number,
): string {
  const material = `${productId}|${op}|${targetValue}`; // 不含 Secret / 时间 / 随机
  return createHash('sha256').update(material, 'utf8').digest('hex').slice(0, 32);
}
