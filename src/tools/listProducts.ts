import { z } from 'zod';
import type { Tool } from './registry.js';

/**
 * 批量 / 全量查询商品工具（v0.2.2，§4.6 / 需求 §0 / 验收 1）。
 *
 * 让 LLM 能下「列出所有 / 这批商品」意图。非新业务工具类型——是「查询」能力的批量形态
 * （spec §0 已把「批量」列为既有能力）。kind: 'read' → 进 loop.ts 读批，与写防护物理隔离
 * （不变量 1）；读工具直接执行不确认（沿用 v0.0.1 read 语义）。
 *
 * 大脑不做手：LLM 只产领域意图（列全量 / 列这批 id），分页 cursor / cost / 并发度全在适配器内
 * 确定性翻译，LLM 不碰（CLAUDE.md 原则 2）。
 */

const argsSchema = z.object({
  productIds: z.array(z.string().min(1)).optional(), // 不传 = 列全量；传 = 批量读指定
});

type Args = z.infer<typeof argsSchema>;

export const listProductsTool: Tool<Args> = {
  name: 'list_products',
  description:
    'List products with their current price and stock. Omit productIds to list all products in the store; pass productIds to read a specific batch.',
  kind: 'read',
  argsSchema,
  jsonSchema: {
    type: 'object',
    properties: {
      productIds: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional. Specific product IDs to read; omit to list the whole store.',
      },
    },
    additionalProperties: false,
  },
  async handler(args, stores) {
    return stores.product.list(args.productIds ? { ids: args.productIds } : undefined);
  },
};
