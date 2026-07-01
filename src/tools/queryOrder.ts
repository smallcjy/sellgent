import { z } from 'zod';
import type { Tool } from './registry.js';

const argsSchema = z.object({
  orderId: z.string().min(1, 'orderId must not be empty'),
});

type Args = z.infer<typeof argsSchema>;

/** 查询单笔订单（只读，直接执行，无需确认）。 */
export const queryOrderTool: Tool<Args> = {
  name: 'query_order',
  description:
    'Query the current details (status, line items, fulfillment units, total) of a single order by its order ID.',
  kind: 'read',
  argsSchema,
  jsonSchema: {
    type: 'object',
    properties: {
      orderId: {
        type: 'string',
        description: 'The unique order identifier, e.g. 1001',
      },
    },
    required: ['orderId'],
    additionalProperties: false,
  },
  async handler(args, stores) {
    const order = await stores.order.getOrder(args.orderId);
    if (!order) {
      // 失败安全反馈：明确的「未找到」JSON，绝不与成功结果混淆（安全降级须可区分）。
      return JSON.stringify({ found: false, orderId: args.orderId, message: 'Order not found' });
    }
    return JSON.stringify(order);
  },
};
