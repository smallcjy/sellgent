import type { Product } from './product.js';
import type { OperationLogEntry } from '../logging/operationLog.js';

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

  /**
   * 一条已执行写是否可被逆向回滚（v0.1.2 可选方法，NF-1.5 / 实现计划 §4.5）。
   *
   * 适配器最懂平台语义，是可逆性真相源——回滚服务构造逆向写前调用此方法，
   * 不可逆则记 refused + 跳过，绝不伪造逆向写写出错误状态（不变量 6）。
   *
   * 可选：未实现的实现（如 MockProductStore）视为恒可逆（向后兼容，不变量 7）。
   * 本版 HupunAdapter 的改价 / 改库存默认可逆；真实不可逆操作（已发货等）留冒烟期按语义核实。
   */
  isReversible?(entry: OperationLogEntry): boolean;
}
