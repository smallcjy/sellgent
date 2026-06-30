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
