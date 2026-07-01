/**
 * 订单领域模型 —— v0.3.2 新增（平台无关订单语义，与商品线并列的第二条领域抽象）。
 *
 * 所有字段是**平台无关领域语义**（status/lineItems/fulfillmentUnits/total），
 * 不出现 displayFulfillmentStatus / FulfillmentOrder / gid:// 等平台符号
 * （那些是适配器内符号，不变量 5 / NF-2.3）。金额沿用 v0.2.1 价格形态
 * （十进制字符串 + 币种；单店单币种）。
 */

/** 履约状态（抽象枚举；适配器映射平台枚举；平台无关）。 */
export type OrderStatus = 'unfulfilled' | 'partial' | 'fulfilled' | 'on_hold' | 'cancelled';

/** 金额（与 v0.2.1 价格同形态：十进制字符串 + 币种；单店单币种）。 */
export interface Money {
  amount: string;
  currency: string;
}

/** 订单行项（一个下单条目）。 */
export interface OrderLineItem {
  /** 行项领域 id（适配器内翻译为平台 GID） */
  id: string;
  /** 行项标题 */
  title: string;
  /** 数量 */
  quantity: number;
  /** SKU 码（可空——平台允许行项无 SKU，NF-2.4 安全降级） */
  sku?: string;
}

/** 一个可履约单元（对应 Shopify FulfillmentOrder；平台无关）。 */
export interface FulfillmentUnit {
  /** 履约单元领域 id（履约写操作的目标） */
  id: string;
  /** 该单元的履约状态 */
  status: OrderStatus;
}

/** 订单领域模型。 */
export interface Order {
  /** 订单领域 id（裸 id，非 GID） */
  id: string;
  /** 人读订单号（Shopify Order.name，如 "#1001"） */
  name: string;
  /** 整单聚合履约状态 */
  status: OrderStatus;
  /** 创建时间（ISO 时间串） */
  createdAt: string;
  /** 订单总额（只读透传；绝不用于跳过确认） */
  total: Money;
  /** 订单行项列表 */
  lineItems: OrderLineItem[];
  /** 可履约单元列表（履约写操作的目标；单 location 通常长度为 1） */
  fulfillmentUnits?: FulfillmentUnit[];
}
