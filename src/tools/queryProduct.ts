import { z } from 'zod';
import type { Tool } from './registry.js';

const argsSchema = z.object({
  productId: z.string().min(1, 'productId 不能为空'),
});

type Args = z.infer<typeof argsSchema>;

/** 查询商品信息（只读，直接执行，无需确认）。 */
export const queryProductTool: Tool<Args> = {
  name: 'query_product',
  description: '查询单个商品的当前信息（标题、价格、库存）。根据商品 ID 查询。',
  kind: 'read',
  argsSchema,
  jsonSchema: {
    type: 'object',
    properties: {
      productId: {
        type: 'string',
        description: '商品的唯一标识 ID，例如 SKU12345',
      },
    },
    required: ['productId'],
    additionalProperties: false,
  },
  async handler(args, store) {
    const product = await store.get(args.productId);
    if (!product) {
      throw new Error(`商品不存在：${args.productId}`);
    }
    return product;
  },
};
