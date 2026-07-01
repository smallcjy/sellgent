import { z } from 'zod';
import type { Tool } from './registry.js';

/**
 * 列订单工具（v0.3.2，kind:read）。
 *
 * LLM 只下领域筛选意图（按状态 / 起始时间 / 上限）；状态 / 时间过滤下推到平台，
 * 分页 cursor / 限流 cost 全在适配器内确定性翻译，LLM 不碰（CLAUDE.md 原则 2）。
 * kind:'read' → 与写防护物理隔离（不变量 1），读直接执行不确认。
 */

const STATUSES = ['unfulfilled', 'partial', 'fulfilled', 'on_hold', 'cancelled'] as const;

const argsSchema = z.object({
  status: z.enum(STATUSES).optional(),
  since: z.string().min(1).optional(), // ISO 时间串；≥ since
  limit: z.number().int().positive().optional(),
});

type Args = z.infer<typeof argsSchema>;

export const listOrdersTool: Tool<Args> = {
  name: 'list_orders',
  description:
    'List orders, optionally filtered by fulfillment status and/or created-since time, with an optional limit. Returns order summaries (status, total, line items).',
  kind: 'read',
  argsSchema,
  jsonSchema: {
    type: 'object',
    properties: {
      status: {
        type: 'string',
        enum: [...STATUSES],
        description: 'Optional. Filter by fulfillment status.',
      },
      since: {
        type: 'string',
        description: 'Optional. ISO timestamp; only orders created at or after this time.',
      },
      limit: {
        type: 'integer',
        exclusiveMinimum: 0,
        description: 'Optional. Maximum number of orders to return.',
      },
    },
    additionalProperties: false,
  },
  async handler(args, stores) {
    const orders = await stores.order.listOrders({
      status: args.status,
      since: args.since,
      limit: args.limit,
    });
    return JSON.stringify(orders);
  },
};
