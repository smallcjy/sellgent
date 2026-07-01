/**
 * 电商领域抽象层 —— 领域意图类型（v0.3.1，§4.3）。平台无关，内核 / 平台零感知。
 *
 * 本层是 CLAUDE.md 概念分层里「电商领域抽象层」的首次落地：内核之上、CLI 之下的语义薄编排层。
 * 结构红线（不变量 1 / NF-1.2 / V-02）：本层只产**领域意图**与**工具调用序列**，
 * 物理上不引用 store 写方法、不持平台 client、不发请求——写的落地唯一经内核既有写通路。
 */

/**
 * 筛选条件（§10-4 定档：只做四类必需 + 可选 variant 维度，不做通用筛选 DSL）。
 * 覆盖「库存不足补货」「按区间调价」「按品类筛」典型意图。各条件 AND 组合（都满足才命中）。
 */
export interface FilterSpec {
  /** 库存低于此值（补货意图）。 */
  stockLt?: number;
  /** 库存高于此值。 */
  stockGt?: number;
  /** 价格区间 [min, max]（闭区间，调价意图）。 */
  priceBetween?: [number, number];
  /** 标题包含此关键字（近似「类目」筛）。 */
  titleContains?: string;
  /** true = 按 variant 逐个评估并产出 variant 候选；false / 缺省 = 按 product 默认值。 */
  variantLevel?: boolean;
}

/** 筛选命中的一个候选（带限定 id，供后续逐个发写工具）。 */
export interface Candidate {
  /** 写目标限定 id（裸 productId 或 `<productId>::variant=<variantId>`）。 */
  qualifiedId: string;
  /** 商品标题（展示用）。 */
  title: string;
  /** SKU（variant 维度命中时带；product 维度可空）。 */
  sku?: string;
  /** 命中时的价格（用于 LLM 判断 / 展示）。 */
  price: number;
  /** 命中时的库存（variant 维度为该 variant 各 location 之和；product 维度为默认值）。 */
  stock: number;
}

/** 批量动作（拆解为既有写工具调用的意图）。 */
export interface BulkAction {
  kind: 'setPrice' | 'setStock';
  /** 绝对目标值（绝对设值，沿用不变量 4）。 */
  value: number;
  /** 改库存模式（缺省 absolute）。 */
  stockMode?: 'absolute' | 'delta';
}

/** 拆解产出的一个工具调用意图（工具名 + 入参；落地由内核写通路负责）。 */
export interface PlannedToolCall {
  name: 'update_price' | 'update_stock' | 'fulfill_order';
  args: Record<string, unknown>;
}
