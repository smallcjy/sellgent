import { z } from 'zod';
import type { Tool } from './registry.js';

const argsSchema = z
  .object({
    productId: z.string().min(1, 'productId 不能为空'),
    mode: z.enum(['absolute', 'delta'], {
      errorMap: () => ({ message: 'mode 必须是 absolute 或 delta' }),
    }),
    value: z
      .number({ invalid_type_error: 'value 必须是数字' })
      .int('库存变更必须是整数'),
  })
  .refine((a) => a.mode !== 'absolute' || a.value >= 0, {
    message: '绝对库存不能为负数',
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
    '修改单个商品的库存。mode=absolute 时将库存设为 value；mode=delta 时在当前库存上增减 value（正数增、负数减）。这是写操作，执行前会要求用户确认。',
  kind: 'write',
  argsSchema,
  jsonSchema: {
    type: 'object',
    properties: {
      productId: {
        type: 'string',
        description: '商品的唯一标识 ID，例如 SKU12345',
      },
      mode: {
        type: 'string',
        enum: ['absolute', 'delta'],
        description:
          'absolute=把库存设置为某个绝对值；delta=在当前库存上增减（如“加 50”用 delta + 50，“减 10”用 delta -10）',
      },
      value: {
        type: 'integer',
        description:
          '库存数量。mode=absolute 时为目标库存（>=0）；mode=delta 时为变更量（可正可负）',
      },
    },
    required: ['productId', 'mode', 'value'],
    additionalProperties: false,
  },
  async handler(args, store) {
    if (args.mode === 'absolute') {
      return store.setStock(args.productId, args.value);
    }
    return store.adjustStock(args.productId, args.value);
  },
};
