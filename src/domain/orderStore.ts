import type { Order, OrderStatus } from './order.js';
import type { OperationLogEntry } from '../logging/operationLog.js';

/**
 * 订单操作接口 —— 与 ProductStore 并列的第二条平台适配边界（NF-5.1）。
 *
 * 复刻 ProductStore 范式（方法集 + 三态写语义 + 可逆性标注 + 分页透明 +
 * Mock 可实现 + 零平台渗漏），但方法名不复用。换平台时，改动只落在该接口的
 * 实现内，内核与工具定义不动；接口里不出现任何平台特有字段（NF-5.2 / 不变量 5）。
 *
 * 三态约定（写操作）：写成功 → 返回更新后 Order（executed）；平台业务拒绝 / 鉴权 /
 * 参数 / 幂等拒绝（已履约 / 已取消再履约）→ 抛 Error（failed）；超时 / 网络断 →
 * 抛 UnknownWriteError（unknown，可能已生效，绝不自动重发）。各态不跨越；
 * 内核不感知平台错误码（错误码归类是实现细节）。
 *
 * 变更规则（同 ProductStore）：① 已有方法签名向后兼容（不删不改）；② 扩展用 `?`
 * 可选方法或新增方法，不破坏已有实现；③ 任何扩展须有新异构平台实现支撑。
 */
export interface OrderStore {
  /**
   * 列订单；options 支持按状态 / 时间过滤（下推到平台）。拉不全抛 PartialFetchError（不变量 7）。
   *
   * 分页 / 限流等平台脏细节藏实现内——签名绝不出现 cursor / pageSize（同 ProductStore.list）。
   */
  listOrders(options?: { status?: OrderStatus; since?: string; limit?: number }): Promise<Order[]>;

  /** 按 ID 查订单；不存在返回 null（由上层转为失败安全反馈）。 */
  getOrder(id: string): Promise<Order | null>;

  /**
   * 履约一个订单 / 履约单元（绝对操作：将目标单元标记为已发货），返回更新后的 Order。
   *
   * 已履约 / 已取消 → 抛 Error（failed，幂等拒绝，非静默成功）；超时 → UnknownWriteError（unknown）。
   * 省略 fulfillmentUnitId = 履约整单（默认首个 / 全部单元）。
   */
  fulfillOrder(orderId: string, fulfillmentUnitId?: string): Promise<Order>;

  /** 加订单备注（低风险写，本版可选）。返回更新后的 Order。 */
  addOrderNote?(orderId: string, note: string): Promise<Order>;

  /** 重置到初始种子数据，支持可重复验证（NF-6.1）。 */
  reset(): Promise<void>;

  /**
   * 一条已执行写是否可被逆向回滚（v0.1.2 语义，NF-1.2）。
   *
   * 履约条目**恒为 false**（履约不可逆，不变量 1）；未实现视为恒可逆（向后兼容，
   * 但本版两实现均实现之）。
   */
  isReversible?(entry: OperationLogEntry): boolean;
}
