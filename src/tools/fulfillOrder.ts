import { z } from 'zod';
import type { Tool } from './registry.js';
import type { OperationPreview } from '../confirm/confirm.js';

/**
 * 履约订单（写操作）。
 *
 * 履约不可逆（一旦发货无法撤销），所以写基线风险恒为 high。loadCurrent 返回 undefined，
 * 让裁决管线拿不到「当前值」当放行依据，走偏严的 fail-closed 分支。buildPreview 复用
 * OperationPreview 形态，把不可逆语义显式呈现给用户。
 */

const argsSchema = z.object({
  orderId: z.string().min(1, 'orderId must not be empty'),
  fulfillmentUnitId: z.string().min(1).optional(),
});

type Args = z.infer<typeof argsSchema>;

export const fulfillOrderTool: Tool<Args> = {
  name: 'fulfill_order',
  kind: 'write',
  baseRisk: 'high', // 履约高危，写基线恒 high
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
  // 无当前值可比对 → 裁决管线走偏严的 fail-closed 分支。
  loadCurrent: async () => undefined,
  // 订单预览：复用 OperationPreview 形态，把不可逆语义显式呈现。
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
