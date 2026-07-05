import { z } from 'zod';
import type { Tool } from '../tools/registry.js';
import type { Order, OrderStatus } from '../domain/order.js';

/**
 * 只读跨域工具 assess_order_impact（v0.4.0 实现计划 §4.1）。
 *
 * 用途：在用户对一批商品改价后，只读地评估这些商品的 SKU 命中了哪些**未履约**订单，
 * 把「订单侧受影响清单」如实汇报给用户参考。**绝不修改 / 取消 / 调整任何订单，也绝不改库存**——
 * 它是本项目第一个同时读商品域 + 订单域的工具，但读两个域不等于有更大权限，写能力仍为零。
 *
 * 结构红线（v0.4.0 不变量 1 / NF-1.1）：handler 只调 stores.product.get（取 SKU，只读）
 * + stores.order.listOrders（取未履约订单，只读），绝不出现 setPrice / setStock / adjustStock /
 * fulfillOrder / addOrderNote 等写方法，不持平台 client、不发任何新的平台请求。
 *
 * 安全降级须可区分（不变量 8 / NF-1.5 / NF-3.1）：listOrders 拉不全会抛 PartialFetchError，
 * 此处★不 catch，让失败显式向上传播（工具失败态），绝不静默把半量当全量；「确实零命中」则
 * 返回 affectedOrders:[]（成功态、空结果）——两态错误类型 / 返回结构截然不同。
 */

const argsSchema = z.object({
  productIds: z.array(z.string().min(1)).min(1), // 与 assess_stock_impact 入参同构
});

type Args = z.infer<typeof argsSchema>;

/**
 * 「受改价影响」的未履约状态集合（v0.4.0 §10 定档）：未发货、且改价仍会影响其结算的三态。
 * fulfilled（已发货）/ cancelled（已取消）改价不再影响，排除。on_hold（暂挂）尚未发货，
 * 拿不准偏严兜底纳入（CLAUDE.md 原则 1）。
 */
const UNFULFILLED_STATUSES: OrderStatus[] = ['unfulfilled', 'partial', 'on_hold'];

/** 命中订单的摘要（只透出领域字段，零平台符号渗漏）。 */
interface AffectedOrder {
  id: string;
  name: string; // 人读订单号（如 "#1001"）
  status: OrderStatus;
  matchedLineItems: { sku: string; title: string; quantity: number }[]; // 命中的行项
}

/**
 * 纯函数：在**已拉取的 orders 数组**上，筛出 lineItems 命中 skus 的订单（确定性交叉过滤）。
 *
 * ★不发请求、不调 store——与 orderIntent.ts:filterOrders 同构的「纯数据过滤」形态，
 * 可注入固定数据穷举单测（不依赖 LLM / 网络）。sku 为空的行项跳过（order.ts 允许空 SKU）。
 */
export function filterAffectedOrders(orders: Order[], skus: Set<string>): AffectedOrder[] {
  const affected: AffectedOrder[] = [];
  for (const o of orders) {
    const matched = o.lineItems.filter((li) => li.sku != null && skus.has(li.sku));
    if (matched.length > 0) {
      affected.push({
        id: o.id,
        name: o.name,
        status: o.status,
        matchedLineItems: matched.map((li) => ({
          sku: li.sku!,
          title: li.title,
          quantity: li.quantity,
        })),
      });
    }
  }
  return affected;
}

export const assessOrderImpactTool: Tool<Args> = {
  name: 'assess_order_impact',
  kind: 'read', // ★只读：走 executeRead 不确认；结构上零写能力（handler 只调 get / listOrders）
  baseRisk: 'low',
  description:
    'Read-only: after a price change, show which UNFULFILLED orders (unfulfilled/partial/on_hold) contain the ' +
    'affected products (matched by SKU). Use it to report the order-side impact of a price change for reference. ' +
    'It does NOT change or cancel any order and does NOT change stock — it only reports affected orders.',
  argsSchema,
  jsonSchema: {
    type: 'object',
    properties: {
      productIds: {
        type: 'array',
        items: { type: 'string', minLength: 1 },
        minItems: 1,
        description: 'Product ids (the repriced products) to assess order-side impact for.',
      },
    },
    required: ['productIds'],
    additionalProperties: false,
  },
  async handler(args, stores) {
    // ① 取改价商品的 SKU 集合（只读 product.get；查不到的商品跳过，绝不静默当空）。
    const skus = new Set<string>();
    for (const id of args.productIds) {
      const p = await stores.product.get(id); // 只读；结构上够不到任何写方法
      for (const v of p?.variants ?? []) if (v.sku) skus.add(v.sku); // variant.sku（v0.3.1 已有领域字段）
    }
    // ② 拉三类未履约订单并集（各态一次 listOrders，status 下推平台；listOrders 拉不全会抛
    //    PartialFetchError —— 此处★不 catch，让失败显式向上传播，绝不静默半量当全量，不变量 8 / NF-3.1）。
    const byId = new Map<string, Order>();
    for (const status of UNFULFILLED_STATUSES) {
      const orders = await stores.order.listOrders({ status }); // 只读方法；失败即抛，传播到工具失败态
      for (const o of orders) byId.set(o.id, o); // 并集去重（Map by id）
    }
    // ③ 确定性交叉过滤（纯函数）。零命中 → affectedOrders:[]（成功态、空结果），
    //    与「查询失败抛错」结构上截然不同（安全降级须可区分，NF-1.5 / V-03）。
    const affectedOrders = filterAffectedOrders([...byId.values()], skus);
    return JSON.stringify({ productIds: args.productIds, affectedOrders });
  },
};
