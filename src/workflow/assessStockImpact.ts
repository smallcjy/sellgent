import { z } from 'zod';
import type { Tool } from '../tools/registry.js';

/**
 * 只读工具 assess_stock_impact（v0.3.3 实现计划 checkpoint 4）。
 *
 * 用途：在用户对一批商品做改价 / 改库存决策前，只读地展示这些商品的当前库存快照，
 * 让用户看清「受影响商品」的现状。**绝不修改库存，也绝不涉及订单**——只评估商品域
 * 内的库存现状，不做订单履约影响评估（范围收窄的硬约束）。
 *
 * 结构红线（同 find_products 的不变量 1）：handler 只调 stores.product.get（只读），
 * 绝不访问 stores 上的 order 字段、绝不出现 setPrice / setStock / adjustStock 等写方法。
 */

const argsSchema = z.object({
  productIds: z.array(z.string().min(1)).min(1),
});

type Args = z.infer<typeof argsSchema>;

/** 单个商品的库存快照；查不到时 found:false，绝不与 stock:0 混淆（安全降级须可区分）。 */
type StockSnapshot =
  | { id: string; title: string; stock: number; found: true }
  | { id: string; found: false };

export const assessStockImpactTool: Tool<Args> = {
  name: 'assess_stock_impact',
  kind: 'read', // ★只读：走 executeRead 不确认；结构上无写能力（handler 只调 product.get）
  baseRisk: 'low',
  description:
    'Read-only: show the current stock snapshot for a given list of product ids, so you can see ' +
    'the current stock of products that would be affected by a price/stock decision. Does NOT modify ' +
    'anything and does NOT touch orders — it only reports current product stock.',
  argsSchema,
  jsonSchema: {
    type: 'object',
    properties: {
      productIds: {
        type: 'array',
        items: { type: 'string', minLength: 1 },
        minItems: 1,
        description: 'Product ids to look up the current stock snapshot for.',
      },
    },
    required: ['productIds'],
    additionalProperties: false,
  },
  async handler(args, stores) {
    const snapshots: StockSnapshot[] = await Promise.all(
      args.productIds.map(async (id): Promise<StockSnapshot> => {
        const p = await stores.product.get(id); // 只读；结构上够不到订单适配边界
        if (!p) return { id, found: false }; // 查不到 ≠ 库存 0，显式区分（安全降级）
        return { id: p.id, title: p.title, stock: p.stock, found: true };
      }),
    );
    return JSON.stringify({ snapshots });
  },
};
