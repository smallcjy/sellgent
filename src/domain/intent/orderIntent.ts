import { z } from 'zod';
import type { Tool } from '../../tools/registry.js';
import type { Order, OrderStatus } from '../order.js';
import type { PlannedToolCall } from './types.js';

/**
 * 订单领域意图层（v0.3.2，§4.5 / 不变量 8 / V-08）—— 复刻 v0.3.1 商品意图范式一比一。
 *
 * 结构红线（不变量 8 / V-08）：本模块**物理上零写能力**——只 import 领域类型，绝不 import
 * OrderStore 写方法（fulfillOrder）、绝不持平台 client、绝不发请求（fetch / gqlPost）。
 * 履约的落地唯一经内核既有写通路（fulfill_order 写工具 → 确认门 → 适配器）。
 * 本层只产**候选**与**工具调用意图**（PlannedToolCall[]），交内核逐个过确认门。
 */

/** 订单筛选条件（§4.5：状态 + 时间窗；不做通用筛选 DSL）。 */
export interface OrderFilterSpec {
  /** 按履约状态筛。 */
  status?: OrderStatus;
  /** 近 N 天内创建的订单（按 createdAt 与当前时间比较）。 */
  sinceDays?: number;
}

/**
 * 纯函数：在**已拉取的 orders 数组**上筛候选（调用方 find_orders 先 listOrders 拉好传入；
 * 自身绝不发请求、绝不调 store）。确定性，可注入固定数据穷举单测（不依赖 LLM / 网络）。
 *
 * status 精确匹配；sinceDays 若给出则按 createdAt ≥ (now - sinceDays 天) 过滤（AND 组合）。
 */
export function filterOrders(orders: Order[], spec: OrderFilterSpec, now: Date = new Date()): Order[] {
  const cutoff =
    spec.sinceDays != null ? now.getTime() - spec.sinceDays * 24 * 60 * 60 * 1000 : null;
  return orders.filter((o) => {
    if (spec.status && o.status !== spec.status) return false;
    if (cutoff != null && new Date(o.createdAt).getTime() < cutoff) return false;
    return true;
  });
}

/**
 * 纯函数：把候选订单拆解成既有 fulfill_order 写工具的调用意图序列。
 *
 * 结构红线（不变量 8 / V-08）：★绝不调 OrderStore.fulfillOrder——只产「调用意图」，
 * 落地是内核写通路（确认门 → 适配器）的事。
 */
export function planFulfillment(candidates: Order[]): PlannedToolCall[] {
  return candidates.map((o) => ({ name: 'fulfill_order', args: { orderId: o.id } }));
}

const STATUSES = ['unfulfilled', 'partial', 'fulfilled', 'on_hold', 'cancelled'] as const;

const argsSchema = z.object({
  status: z.enum(STATUSES).optional(),
  sinceDays: z.number().optional(),
}) satisfies z.ZodType<OrderFilterSpec>;

type Args = z.infer<typeof argsSchema>;

/**
 * 只读领域工具 find_orders（v0.3.2，§4.5 / 不变量 8 / V-08）。
 *
 * kind:'read' → 走 loop.ts 读批（executeRead），直接执行不确认，与写防护物理隔离（不变量 8）。
 * handler 只调 stores.order.listOrders（读）+ filterOrders（纯函数）——结构上无写能力。
 * 把候选（含 id）+ 可读建议描述回 LLM；LLM 据此逐个发既有 fulfill_order 写，逐个过确认门。
 * 本工具绝不调 store 写方法、绝不履约。
 */
export const findOrdersTool: Tool<Args> = {
  name: 'find_orders',
  kind: 'read',
  description:
    'Find orders matching status/time criteria. Read-only: returns candidates with their ids ' +
    'so you can then issue fulfill_order for each candidate. Does NOT fulfill anything.',
  argsSchema,
  jsonSchema: {
    type: 'object',
    properties: {
      status: {
        type: 'string',
        enum: [...STATUSES],
        description: 'Optional. Match orders with this fulfillment status.',
      },
      sinceDays: {
        type: 'number',
        description: 'Optional. Match orders created within the last N days.',
      },
    },
    additionalProperties: false,
  },
  async handler(args, stores) {
    // 只读拉全量（status 下推到平台；适配器内分页 / 限流，领域层不碰）。
    const all = await stores.order.listOrders({ status: args.status });
    const matched = filterOrders(all, args); // 确定性筛选纯函数（sinceDays 在此本地过滤）
    // 返回候选 + 可读建议（LLM 据此发既有 fulfill_order 写；这里绝不调 store 写，不变量 8）。
    return JSON.stringify({ count: matched.length, candidates: matched });
  },
};
