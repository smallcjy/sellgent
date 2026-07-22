import { z } from 'zod';
import type { Tool } from './registry.js';

/**
 * 批量 / 全量查询商品工具。
 *
 * 让 LLM 能下「列出所有 / 这批商品」的意图，是「查询」能力的批量形态。kind: 'read'，
 * 与写防护物理隔离，直接执行不需要确认。
 *
 * LLM 只产出领域意图（列全量 / 列这批 id），分页 cursor / cost / 并发度全在适配器内做
 * 确定性翻译，LLM 不碰。
 */

const argsSchema = z.object({
  productIds: z.array(z.string().min(1)).optional(), // 不传 = 列全量；传 = 批量读指定的这批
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
