import type { Candidate, BulkAction, PlannedToolCall } from './types.js';

/**
 * 领域层拆解纯函数（v0.3.1，§4.3 / NF-1.1 / V-04）。
 *
 * 把候选 + 动作拆成 PlannedToolCall[]（既有写工具 update_price / update_stock 的调用意图，
 * 限定 id 进 productId），交内核既有 executeWriteBatch 逐个过确认门。
 *
 * 结构红线（不变量 1 / NF-1.2）：★绝不在此调用 store.setPrice / setStock / adjustStock——
 * 只产「调用意图」，落地是内核写通路的事。本模块只 import 领域类型，不 import ProductStore /
 * 不发请求 / 不持平台 client（grep src/domain/intent/ 无写方法调用是 V-02 硬断言）。
 */
export function planBulkAction(candidates: Candidate[], action: BulkAction): PlannedToolCall[] {
  return candidates.map((c) => {
    if (action.kind === 'setPrice') {
      return { name: 'update_price', args: { productId: c.qualifiedId, newPrice: action.value } };
    }
    return {
      name: 'update_stock',
      args: { productId: c.qualifiedId, mode: action.stockMode ?? 'absolute', value: action.value },
    };
  });
}
