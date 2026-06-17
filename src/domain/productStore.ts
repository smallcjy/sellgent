import type { Product } from './product.js';

/**
 * 商品操作接口 —— 唯一一条平台适配边界（NF-5.1）。
 *
 * Mock 是其唯一实现；换成 ERP / 速卖通时，改动只落在该接口的实现内，
 * 内核与工具定义不动。接口里不出现任何 Mock / ERP 特有字段（NF-5.2）。
 */
export interface ProductStore {
  /** 按 ID 查询商品；不存在返回 null（由上层转为失败安全反馈）。 */
  get(id: string): Promise<Product | null>;

  /** 设置绝对价格，返回更新后的商品。商品不存在时抛错。 */
  setPrice(id: string, price: number): Promise<Product>;

  /** 设置绝对库存，返回更新后的商品。商品不存在时抛错。 */
  setStock(id: string, stock: number): Promise<Product>;

  /** 相对调整库存（可正可负），返回更新后的商品。商品不存在时抛错。 */
  adjustStock(id: string, delta: number): Promise<Product>;

  /** 重置到初始种子数据，支持可重复验证（NF-6.1）。 */
  reset(): Promise<void>;
}
