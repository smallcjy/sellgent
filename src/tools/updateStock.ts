import { z } from 'zod';
import type { Tool } from './registry.js';

const argsSchema = z
  .object({
    productId: z.string().min(1, 'productId must not be empty'),
    mode: z.enum(['absolute', 'delta'], {
      errorMap: () => ({ message: 'mode must be absolute or delta' }),
    }),
    value: z
      .number({ invalid_type_error: 'value must be a number' })
      .int('stock change must be an integer'),
  })
  .refine((a) => a.mode !== 'absolute' || a.value >= 0, {
    message: 'absolute stock cannot be negative',
    path: ['value'],
  });

type Args = z.infer<typeof argsSchema>;

/**
 * 修改商品库存（写操作，受人工确认节点管控）。
 * 同时支持绝对值（mode=absolute）与相对变更（mode=delta，可正可负）。
 */
export const updateStockTool: Tool<Args> = {
  name: 'update_stock',
  description:
    'Update the stock of a single product. When mode=absolute, set the stock to value; when mode=delta, add value to the current stock (positive increases, negative decreases). This is a write operation and requires user confirmation before executing.',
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
      mode: {
        type: 'string',
        enum: ['absolute', 'delta'],
        description:
          'absolute=set the stock to an absolute value; delta=add to or subtract from the current stock (e.g. "add 50" uses delta + 50, "subtract 10" uses delta -10)',
      },
      value: {
        type: 'integer',
        description:
          'Stock quantity. When mode=absolute, the target stock (>=0); when mode=delta, the change amount (positive or negative)',
      },
    },
    required: ['productId', 'mode', 'value'],
    additionalProperties: false,
  },
  async handler(args, stores) {
    if (args.mode === 'absolute') {
      return stores.product.setStock(args.productId, args.value);
    }
    return stores.product.adjustStock(args.productId, args.value);
  },
};
