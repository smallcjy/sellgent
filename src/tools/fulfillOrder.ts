import { z } from 'zod';
import type { Tool } from './registry.js';
import type { OperationPreview } from '../confirm/confirm.js';

/**
 * 履约订单（写操作，MOAT 守护）。
 *
 * 履约不可逆（一旦发货无法撤销），故写基线风险恒 high（最危险假设兜底，实现计划 §4.2）。
 * loadCurrent 返回 undefined → 裁决管线不拿「商品 current」当放行依据，走 fail-closed 偏严
 * （gate.ts 字节不变）。buildPreview 复用 OperationPreview 形态，把不可逆语义显式呈现给用户。
 */

const argsSchema = z.object({
  orderId: z.string().min(1, 'orderId must not be empty'),
  fulfillmentUnitId: z.string().min(1).optional(),
});

type Args = z.infer<typeof argsSchema>;

export const fulfillOrderTool: Tool<Args> = {
  name: 'fulfill_order',
  kind: 'write',
  baseRisk: 'high', // 履约高危，写基线恒 high（最危险假设兜底）
  description:
    'Mark an order (or a specific fulfillment unit) as fulfilled/shipped. IRREVERSIBLE: once shipped it cannot be undone. Requires explicit user confirmation.',
  argsSchema,
  jsonSchema: {
    type: 'object',
    properties: {
      orderId: {
        type: 'string',
        description: 'The unique order identifier, e.g. 1001',
      },
      fulfillmentUnitId: {
        type: 'string',
        description:
          'Optional. The specific fulfillment unit to ship; omit to fulfill the whole order.',
      },
    },
    required: ['orderId'],
    additionalProperties: false,
  },
  // ★ 无「商品 current」→ 裁决管线 fail-closed 偏严（gate.ts 不变）。
  loadCurrent: async () => undefined,
  // 订单预览：复用 OperationPreview 形态（confirm.ts 字段），把不可逆语义显式呈现。
  buildPreview: (args): OperationPreview => ({
    action: 'Fulfill order (ship)',
    productId: args.orderId,
    productTitle: '(order)',
    field: 'Fulfillment',
    currentValue: 'unfulfilled',
    targetValue: 'fulfilled — IRREVERSIBLE',
  }),
  async handler(args, stores) {
    return stores.order.fulfillOrder(args.orderId, args.fulfillmentUnitId);
  },
};
