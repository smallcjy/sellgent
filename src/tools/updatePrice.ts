import { z } from 'zod';
import type { Tool } from './registry.js';

const argsSchema = z.object({
  productId: z.string().min(1, 'productId 不能为空'),
  newPrice: z
    .number({ invalid_type_error: 'newPrice 必须是数字' })
    .positive('价格必须大于 0'),
});

type Args = z.infer<typeof argsSchema>;

/** 修改商品价格（写操作，受人工确认节点管控）。 */
export const updatePriceTool: Tool<Args> = {
  name: 'update_price',
  description:
    '修改单个商品的价格为指定的新价格（绝对值，单位：元）。这是写操作，执行前会要求用户确认。',
  kind: 'write',
  argsSchema,
  jsonSchema: {
    type: 'object',
    properties: {
      productId: {
        type: 'string',
        description: '商品的唯一标识 ID，例如 SKU12345',
      },
      newPrice: {
        type: 'number',
        description: '新价格，单位元，必须大于 0',
        exclusiveMinimum: 0,
      },
    },
    required: ['productId', 'newPrice'],
    additionalProperties: false,
  },
  async handler(args, store) {
    return store.setPrice(args.productId, args.newPrice);
  },
};
