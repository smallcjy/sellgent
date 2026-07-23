/**
 * 声明式约束层——类型定义（内核外、领域外的独立一层）。
 *
 * LoadResult 用 {loaded, failed} 双结构区分「无 spec」（两者皆空）与「加载失败」
 * （failed 非空）——反转 Claude Code 用同一个 [] 兜底「目录空」与「加载失败」的取向
 * （两者对下游语义不同：spec 进定价语义，加载失败当空集会误判）。
 */

/** 一个重量分档：[minWeight, maxWeight) 区间 + 该档加价率。 */
export interface BoundedTier {
  minWeight: number;
  maxWeight: number;
  markupRate: number;
}

/** 定价 spec——本版唯一一种有界函数类：重量分档分段线性加价率。 */
export interface PricingSpec {
  /** 形状标识（未来枚举扩展钩子，本版只此一种）。 */
  kind: 'weight_tier_markup';
  /** 展示名，也是 LLM 跨文件选择的依据。 */
  name: string;
  /** 一句适用范围描述，供 LLM 语义匹配选择。 */
  appliesTo: string;
  tiers: BoundedTier[];
  cap?: number;
  floor?: number;
  /** 来源文件路径（trace/审计定位用，非用户填写字段）。 */
  sourcePath: string;
}

/** 单个 spec 文件加载/校验失败，必带定位信息。 */
export interface SpecLoadFailure {
  path: string;
  reason: string;
}

/**
 * 加载结果双结构：
 * - loaded 空 + failed 空 = 「无 spec」（明确状态，非错误）
 * - failed 非空 = 「加载失败」（每条带定位）
 * 两者物理上不可混淆——消费方走不同分支。
 */
export interface LoadResult {
  loaded: PricingSpec[];
  failed: SpecLoadFailure[];
}
