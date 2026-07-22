import { z } from 'zod';
import type { Tool } from './registry.js';

const argsSchema = z.object({
  productId: z.string().min(1, 'productId must not be empty'),
  newPrice: z
    .number({ invalid_type_error: 'newPrice must be a number' })
    .positive('price must be greater than 0'),
});

type Args = z.infer<typeof argsSchema>;

/** 修改商品价格（写操作，受人工确认节点管控）。 */
export const updatePriceTool: Tool<Args> = {
  name: 'update_price',
  description:
    'Set the price of a single product to the given new price (absolute value, in yuan). This is a write operation and requires user confirmation before executing.',
  kind: 'write',
  baseRisk: 'medium', // default risk for write tools; assume the worst when unspecified
  argsSchema,
  jsonSchema: {
    type: 'object',
    properties: {
      productId: {
        type: 'string',
        description: 'The unique product identifier, e.g. SKU12345',
      },
      newPrice: {
        type: 'number',
        description: 'The new price in yuan; must be greater than 0',
        exclusiveMinimum: 0,
      },
    },
    required: ['productId', 'newPrice'],
    additionalProperties: false,
  },
  async handler(args, stores) {
    return stores.product.setPrice(args.productId, args.newPrice);
  },
};
