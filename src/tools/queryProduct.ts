import { z } from 'zod';
import type { Tool } from './registry.js';

const argsSchema = z.object({
  productId: z.string().min(1, 'productId must not be empty'),
});

type Args = z.infer<typeof argsSchema>;

/** 查询商品信息（只读，直接执行，无需确认）。 */
export const queryProductTool: Tool<Args> = {
  name: 'query_product',
  description:
    'Query the current information (title, price, stock) of a single product by its product ID.',
  kind: 'read',
  argsSchema,
  jsonSchema: {
    type: 'object',
    properties: {
      productId: {
        type: 'string',
        description: 'The unique product identifier, e.g. SKU12345',
      },
    },
    required: ['productId'],
    additionalProperties: false,
  },
  async handler(args, stores) {
    const product = await stores.product.get(args.productId);
    if (!product) {
      throw new Error(`Product not found: ${args.productId}`);
    }
    return product;
  },
};
