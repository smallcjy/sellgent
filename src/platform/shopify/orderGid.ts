/**
 * 订单 GraphQL 文档 + GID 转换 + 领域意图↔variables 翻译（v0.3.2，§4.2）—— 确定性纯逻辑，LLM 不碰。
 *
 * 把内核领域意图（查哪些订单 / 按什么状态过滤 / 履约哪个单元）翻译成 Shopify GraphQL 文档 +
 * variables，并把 Shopify 订单节点解析成平台无关领域 Order。全是可单测纯函数：query / mutation
 * 名、input 结构、GID 格式、状态枚举映射绝不经 LLM（避免幻觉错误 GraphQL，需求 §2.1「大脑不做手」）。
 * 协议形态事实（字段名 / 状态枚举 / 过滤 token / mutation 形态）动笔期已核（Shopify 2026-04 官方文档）。
 *
 * 关键边界（不变量 5 / NF-2.3）：extractOrder 返回**领域语义**——id 转朴素 id（fromGid，不暴露
 * GID）、status 转抽象枚举（不暴露 displayFulfillmentStatus / FulfillmentOrderStatus 平台符号）。
 * 缺字段安全降级（NF-2.4）：可选字段降级 undefined、未知状态保守落 'unfulfilled'，绝不静默杜撰。
 */

import { toGid, fromGid } from './gid.js';
import type { Order, OrderLineItem, FulfillmentUnit, OrderStatus } from '../../domain/order.js';

/**
 * 列表 query（§4.2）—— orders 连接 + 游标分页 + 状态 / 时间过滤（$query）+ 排序。
 * 节点字段与单订单 ORDER_QUERY 对齐：整单状态 / 取消时间 / 总额 / 行项 / 可履约单元。
 * $first 由 Config 注入；lineItems / fulfillmentOrders 页大小固化初值（超大集分页留冒烟，§1.1）。
 */
export const ORDERS_QUERY = `query($first:Int!, $after:String, $query:String, $sortKey:OrderSortKeys){
  orders(first:$first, after:$after, query:$query, sortKey:$sortKey){
    nodes{ id name createdAt displayFulfillmentStatus cancelledAt
      totalPriceSet{ shopMoney{ amount currencyCode } }
      lineItems(first:50){ nodes{ id title quantity sku } }
      fulfillmentOrders(first:10){ nodes{ id status } } }
    pageInfo{ hasNextPage endCursor } } }`;

/** 单订单 query（§4.2）—— 按 id 取单条，节点字段与 ORDERS_QUERY 完全一致。 */
export const ORDER_QUERY = `query($id:ID!){
  order(id:$id){ id name createdAt displayFulfillmentStatus cancelledAt
    totalPriceSet{ shopMoney{ amount currencyCode } }
    lineItems(first:50){ nodes{ id title quantity sku } }
    fulfillmentOrders(first:10){ nodes{ id status } } } }`;

/**
 * 履约 mutation（§4.2）—— fulfillmentCreate（非已弃用的 fulfillmentCreateV2）。
 * 输入按 FulfillmentInput；返回 fulfillment{id status} + userErrors（统一错误通路）。
 */
export const FULFILLMENT_MUTATION = `mutation($fulfillment:FulfillmentInput!){
  fulfillmentCreate(fulfillment:$fulfillment){
    fulfillment{ id status } userErrors{ field message } } }`;

/** 订单备注 mutation（§4.2，可选）—— orderUpdate 写 note；返回 order{id} + userErrors。 */
export const ADD_NOTE_MUTATION = `mutation($input:OrderInput!){
  orderUpdate(input:$input){ order{ id } userErrors{ field message } } }`;

/**
 * 平台状态枚举 → 抽象 OrderStatus 映射（§4.2）—— 确定性纯函数，LLM 不碰。
 *
 * 取消优先（cancelledAt truthy → 'cancelled'，压过一切履约态）。已知履约态精确映射；
 * 未知 / 已弃用 / 履约进行中等一律保守落 'unfulfilled'（fail-safe，NF-2.4，绝不杜撰更进的态）。
 * 同一函数复用于整单 displayFulfillmentStatus 与 FulfillmentOrderStatus（后者传 cancelledAt=null）。
 */
export function mapStatus(displayStatus: string, cancelledAt: string | null): OrderStatus {
  if (cancelledAt) return 'cancelled'; // 取消优先，压过履约态
  switch (displayStatus) {
    case 'FULFILLED':
      return 'fulfilled';
    case 'PARTIALLY_FULFILLED':
      return 'partial';
    case 'ON_HOLD':
      return 'on_hold';
    case 'CLOSED': // FulfillmentOrderStatus：已闭合 ≈ 已履约
      return 'fulfilled';
    case 'CANCELLED': // FulfillmentOrderStatus：单元级取消
      return 'cancelled';
    // UNFULFILLED / IN_PROGRESS / SCHEDULED / REQUEST_DECLINED / OPEN /
    // PENDING_FULFILLMENT / RESTOCKED / 及一切未知值 → 保守落 unfulfilled。
    default:
      return 'unfulfilled';
  }
}

/**
 * 领域过滤条件 → Shopify search query 字符串（§4.2）—— 确定性翻译，LLM 不碰。
 *
 * 注意：过滤 token 用小写值（fulfillment_status:unshipped / shipped / partial），与状态枚举常量
 * （UNFULFILLED …）不同，是 Shopify search 语法的独立词表（动笔期已核）。多条件空格连接（AND 语义）；
 * 无任何条件 → undefined（上层据此不传 $query，拉全量）。
 */
export function ordersQueryString(opts: { status?: OrderStatus; since?: string }): string | undefined {
  const parts: string[] = [];
  switch (opts.status) {
    case 'unfulfilled':
      parts.push('fulfillment_status:unshipped');
      break;
    case 'fulfilled':
      parts.push('fulfillment_status:shipped');
      break;
    case 'partial':
      parts.push('fulfillment_status:partial');
      break;
    // on_hold / cancelled 无对应 fulfillment_status token；不下推（留上层内存过滤或后续版本）。
    default:
      break;
  }
  if (opts.since) parts.push(`created_at:>=${opts.since}`);
  return parts.length > 0 ? parts.join(' ') : undefined;
}

/**
 * Shopify 订单节点 → 平台无关领域 Order（§4.2）—— 确定性解析，可对拍。
 *
 * id / lineItem id / fulfillmentUnit id 转朴素 id（fromGid，不暴露 GID）；status 转抽象枚举。
 * 缺 / 空字段安全降级（NF-2.4）：可选 sku → undefined，缺行项 → []，缺总额 → 空 Money，
 * 缺 fulfillmentOrders → undefined；良构但稀疏的节点绝不抛错。
 */
export function extractOrder(node: any): Order {
  const shopMoney = node?.totalPriceSet?.shopMoney;
  const total = {
    amount: typeof shopMoney?.amount === 'string' ? shopMoney.amount : '',
    currency: typeof shopMoney?.currencyCode === 'string' ? shopMoney.currencyCode : '',
  };

  const liNodes = node?.lineItems?.nodes;
  const lineItems: OrderLineItem[] = Array.isArray(liNodes)
    ? liNodes
        .map((li: any): OrderLineItem | null => {
          if (!li || typeof li.id !== 'string') return null; // 无 id 的行项跳过（不杜撰）
          return {
            id: fromGid(li.id),
            title: typeof li.title === 'string' ? li.title : '',
            quantity: typeof li.quantity === 'number' ? li.quantity : 0,
            sku: typeof li.sku === 'string' ? li.sku : undefined,
          };
        })
        .filter((li: OrderLineItem | null): li is OrderLineItem => li != null)
    : [];

  const foNodes = node?.fulfillmentOrders?.nodes;
  const fulfillmentUnits: FulfillmentUnit[] | undefined = Array.isArray(foNodes)
    ? foNodes
        .map((fo: any): FulfillmentUnit | null => {
          if (!fo || typeof fo.id !== 'string') return null;
          return {
            id: fromGid(fo.id),
            status: mapStatus(typeof fo.status === 'string' ? fo.status : '', null),
          };
        })
        .filter((fo: FulfillmentUnit | null): fo is FulfillmentUnit => fo != null)
    : undefined;

  return {
    id: typeof node?.id === 'string' ? fromGid(node.id) : '',
    name: typeof node?.name === 'string' ? node.name : '',
    status: mapStatus(
      typeof node?.displayFulfillmentStatus === 'string' ? node.displayFulfillmentStatus : '',
      typeof node?.cancelledAt === 'string' ? node.cancelledAt : null,
    ),
    createdAt: typeof node?.createdAt === 'string' ? node.createdAt : '',
    total,
    lineItems,
    fulfillmentUnits,
  };
}

/**
 * 领域意图 → 履约 variables（§4.2）—— 确定性翻译，LLM 不碰。
 * 省略 fulfillmentOrderLineItems = 履约整个单元（whole-unit fulfill）；fulfillmentOrderId 转 GID。
 */
export function fulfillVars(fulfillmentOrderId: string): Record<string, unknown> {
  return {
    fulfillment: {
      lineItemsByFulfillmentOrder: [
        { fulfillmentOrderId: toGid(fulfillmentOrderId, 'FulfillmentOrder') },
      ],
    },
  };
}
