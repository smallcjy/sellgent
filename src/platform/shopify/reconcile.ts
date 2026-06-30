/**
 * unknown 态主动对账（v0.3.0，§4.4 / 消化降级 #41）—— 纯函数 + 进程内待对账队列类型。
 *
 * 写命中 unknown（超时 / 网络断）后，把「待对账」排进 ShopifyAdapter 内的进程内队列；
 * 下次 get/list 命中同 id 时，用刚读到的 current 与「写前 before / 期望 attemptedAfter」三值比对，
 * 收敛为 executed / failed / unknown。对账是纯函数、无副作用、绝不发任何写（不变量 1 / NF-1.2）。
 *
 * price 比对用整数 minor units（×100 取整，§1 选型）：Shopify Money 精度到分，乘 100 取整
 * 消除浮点误差、无 epsilon 容差争议；库存本就是整数，直接比对。
 */

import type { Product } from '../../domain/product.js';

/** 一笔待对账（写命中 unknown 时排入；下次读同 id 消化）。只存领域值，不含平台符号（不变量 2）。 */
export interface PendingReconcile {
  id: string;
  /** 写前真实平台值（来自 OperationLog 的 unknown 条目 before）。 */
  before: { price: number; stock: number };
  /** 期望落地值（来自 OperationLog 的 unknown 条目 after，去掉 unconfirmed 标记）。 */
  attemptedAfter: { price: number; stock: number };
  /** 原 unknown 条目的 timestamp（对账留痕 reconciledOf 指向它）。 */
  unknownAt: string;
}

export type ReconcileOutcome = 'executed' | 'failed' | 'unknown';

/** price 整数 minor units（分 / cent）比对：×100 取整消除浮点误差（§1）。 */
export function samePrice(a: number, b: number): boolean {
  return Math.round(a * 100) === Math.round(b * 100);
}

/** 库存比对：本就是整数，直接相等。 */
export function sameStock(a: number, b: number): boolean {
  return a === b;
}

/**
 * 三值对账（需求 §3.3 / NF-3.3）：纯函数，无副作用、不发任何写（不变量 1）。
 *  - current==null（商品消失）→ unknown（保持，明确提示）
 *  - current==attemptedAfter → executed（操作已落地）
 *  - current==before → failed（未落地且未被他方改动，可建议手动重发）
 *  - 其余（被第三方改动）→ unknown（既非 before 非 after，保持 + 明确提示，绝不臆断收敛）
 */
export function reconcile(
  current: Product | null,
  before: PendingReconcile['before'],
  attemptedAfter: PendingReconcile['attemptedAfter'],
): ReconcileOutcome {
  if (current == null) return 'unknown';
  if (samePrice(current.price, attemptedAfter.price) && sameStock(current.stock, attemptedAfter.stock))
    return 'executed';
  if (samePrice(current.price, before.price) && sameStock(current.stock, before.stock))
    return 'failed';
  return 'unknown';
}
