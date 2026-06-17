/**
 * 商品领域模型 —— v0.0.1 最简字段（规格开放问题已定档）。
 * 属性 / SKU 等留待后续版本。
 */
export interface Product {
  /** 商品唯一标识 */
  id: string;
  /** 商品标题 */
  title: string;
  /** 当前价格（单位：元） */
  price: number;
  /** 当前库存（件） */
  stock: number;
}
