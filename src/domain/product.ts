/**
 * 商品领域模型 —— v0.0.1 最简字段 + v0.3.1 向后兼容加厚（variant / SKU / 多 location）。
 *
 * v0.3.1（§4.1）：旧 4 字段（id/title/price/stock）一字不改，新增可选 variants——旧调用读旧字段
 * 零影响（不变量 3），新能力读 variants。price/stock 沿用「默认（首个）variant 在默认（首个）
 * location」语义（§10-3）。所有字段是**平台无关领域语义**（variant/sku/locations/available），
 * 不出现 inventoryItem/inventoryLevel/GID 等平台符号（那些是适配器内符号，不变量 4 / NF-2.3）。
 */
export interface Product {
  /** 商品唯一标识 */
  id: string;
  /** 商品标题 */
  title: string;
  /** 默认 variant 在默认 location 的价格（v0.0.1 语义，向后兼容；多 variant 见 variants） */
  price: number;
  /** 默认 variant 在默认 location 的可用库存（v0.0.1 语义；多 location 见 variants[].locations） */
  stock: number;
  /** v0.3.1 加厚：商品的 variant 列表（缺省 / 单 variant 商品可为 undefined，向后兼容） */
  variants?: Variant[];
}

/**
 * 一个 variant（SKU 维度，平台无关；Shopify variant / 其他平台等价物）。
 * 只带平台无关领域字段——平台符号（inventoryItem GID 等）绝不进此类型（不变量 4 / NF-2.3）。
 */
export interface Variant {
  /** variant 唯一标识（领域 id；适配器内翻译为平台 GID） */
  id: string;
  /** SKU 码（可空——平台允许 variant 无 SKU，NF-2.4 安全降级） */
  sku?: string;
  /** 该 variant 价格（默认币种） */
  price: number;
  /** 该 variant 在各 location 的库存（单 location 商品长度为 1） */
  locations: LocationStock[];
}

/** 一个 variant 在某 location 的库存。 */
export interface LocationStock {
  /** location 唯一标识（领域 id；适配器翻译为 Location GID） */
  locationId: string;
  /** location 展示名（可空，CLI 展示用） */
  locationName?: string;
  /** 该 location 可用库存（available 语义，§1.1） */
  available: number;
}

/**
 * 创建商品的草稿（v0.5.1 新增，`ProductStore.create` 入参，实现计划 §1 / §4.1）。
 *
 * 纯领域字段，无任何平台符号（不变量：契约无平台渗漏，同 `Product`/`Variant` 的 NF-2.3 纪律）——
 * 平台侧字段名翻译（如 `weightKg`→`WeightInput`、`hsCode`→`harmonizedSystemCode`）归适配器。
 * 字段集判据："发布前创造型确认门要审的字段" + "v0.5.2+ 确定性下游工具（算价 / 配物流）要读的字段"，
 * 不追求覆盖平台商品属性全集（复杂生命周期字段留 #53 剩余，未加厚）。
 *
 * 海关字段（`hsCode` / `countryOfOrigin`）只存不算——跨境「算」侧纪律（#56）从本版起守住，
 * 适配器只原样透传、不做归类判断 / 校验 / 计算。
 */
export interface ProductDraft {
  /** 商品标题（必填，zod/校验层拒空） */
  title: string;
  /** 商品描述（可空） */
  description?: string;
  /** 商品类目（可空，平台无关领域字符串） */
  productType?: string;
  /** 标签列表（可空） */
  tags?: string[];
  /** 商品选项名（如 ["Color","Size"]，可空——单 variant 商品不需要） */
  options?: string[];
  /** 商品图片引用（只存 URL 引用，不做获取 / 上传 / 处理，#63 未定） */
  images?: string[];
  /** 待建 variant 列表（至少一个） */
  variants: DraftVariant[];
}

/** `ProductDraft` 的单个 variant（创建时用，无 id——id 由平台建成后分配）。 */
export interface DraftVariant {
  /** SKU 码（可空，同 `Variant.sku` 语义） */
  sku?: string;
  /** 该 variant 价格（必填，非负） */
  price: number;
  /** 该 variant 重量，单位 kg（可空；适配器翻译为 `WeightInput{unit:KILOGRAMS,value}`） */
  weightKg?: number;
  /** 海关编码（可空，只透传存储，不做归类判断，#56 纪律） */
  hsCode?: string;
  /** 原产地国家代码（可空，只透传存储，不校验 alpha-2 合法性，平台自身校验，#56 纪律） */
  countryOfOrigin?: string;
  /** 各 location 初始库存（可空——省略即不预设库存，由平台默认处理） */
  inventory?: { locationId: string; quantity: number }[];
}
