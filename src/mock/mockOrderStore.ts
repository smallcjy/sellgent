import type { Order, OrderStatus } from '../domain/order.js';
import type { OrderStore } from '../domain/orderStore.js';
import type { OperationLogEntry } from '../logging/operationLog.js';

/**
 * OrderStore 的 Mock 实现（执行层）—— 与 MockProductStore 并列的第二条平台适配边界的内存实现。
 *
 * 启动时以内存种子加载（无外部依赖）；履约写只改内存副本，不触任何外部系统。
 * reset() 重新播种恢复初始值（NF-6.1）。返回一律 structuredClone，杜绝外部改动污染内存。
 *
 * 履约状态机（§4.7）：目标单元 unfulfilled → fulfillOrder → fulfilled；
 * 整单聚合态 = 全部单元 fulfilled ? 'fulfilled' : 'partial'。
 * 已 fulfilled / cancelled 的单元再履约 → 抛错（幂等拒绝，非静默成功）。
 * 履约恒不可逆（isReversible 对 fulfill_order 恒为 false，不变量 1；与 Shopify 实现一致）。
 */
export class MockOrderStore implements OrderStore {
  private orders = new Map<string, Order>();

  constructor() {
    this.seed();
  }

  private seed(): void {
    this.orders = new Map(SEED.map((o) => [o.id, structuredClone(o)]));
  }

  async reset(): Promise<void> {
    this.seed();
  }

  /**
   * 列订单；内存一次返回，无真实分页 / 限流（逻辑空转，同 MockProductStore.list）。
   * options.status → 按整单聚合态过滤；options.since → 按 createdAt 过滤（≥ since）；
   * options.limit → 截断。均为内存过滤（Mock 无平台下推）。
   */
  async listOrders(options?: {
    status?: OrderStatus;
    since?: string;
    limit?: number;
  }): Promise<Order[]> {
    let out = [...this.orders.values()];
    if (options?.status) out = out.filter((o) => o.status === options.status);
    if (options?.since) out = out.filter((o) => o.createdAt >= options.since!);
    if (options?.limit != null) out = out.slice(0, options.limit);
    return out.map((o) => structuredClone(o));
  }

  async getOrder(id: string): Promise<Order | null> {
    const o = this.orders.get(id);
    return o ? structuredClone(o) : null;
  }

  async fulfillOrder(orderId: string, unitId?: string): Promise<Order> {
    const order = this.orders.get(orderId);
    if (!order) throw new Error(`Order not found: ${orderId}`); // failed（不变量 2）

    const units = order.fulfillmentUnits ?? [];
    const unit = unitId ? units.find((u) => u.id === unitId) : units[0];
    if (!unit) throw new Error(`No fulfillment unit: ${orderId}`); // failed

    // 幂等拒绝（非静默成功）：已履约 / 已取消再履约 → 抛错。
    if (unit.status === 'fulfilled' || unit.status === 'cancelled') {
      throw new Error(`Order ${orderId} unit already ${unit.status}.`);
    }

    unit.status = 'fulfilled';
    order.status = units.every((u) => u.status === 'fulfilled') ? 'fulfilled' : 'partial';
    return structuredClone(order); // executed
  }

  /**
   * 履约条目恒不可逆（不变量 1；与 Shopify 实现一致）。其余写（如备注 / 改价）视为可逆。
   */
  isReversible(entry: OperationLogEntry): boolean {
    return entry.toolCall.name !== 'fulfill_order';
  }
}

/**
 * 内存种子（realistic 领域数据，裸 id）：
 * - #1001：未履约单单元 → 可跑 unfulfilled → fulfilled。
 * - #1002：已履约 → 可验幂等拒绝。
 * - #1003：多单元（一已履约一未履约）→ 可验 partial → fulfilled 递进。
 */
const SEED: Order[] = [
  {
    id: '1001',
    name: '#1001',
    status: 'unfulfilled',
    createdAt: '2026-06-20T08:00:00.000Z',
    total: { amount: '99.90', currency: 'USD' },
    lineItems: [{ id: 'li-1001-1', title: 'Wireless Mouse', quantity: 1, sku: 'SKU-MOUSE' }],
    fulfillmentUnits: [{ id: 'fu-1001-1', status: 'unfulfilled' }],
  },
  {
    id: '1002',
    name: '#1002',
    status: 'fulfilled',
    createdAt: '2026-06-21T09:30:00.000Z',
    total: { amount: '249.00', currency: 'USD' },
    lineItems: [{ id: 'li-1002-1', title: 'Mechanical Keyboard', quantity: 1, sku: 'SKU-KB' }],
    fulfillmentUnits: [{ id: 'fu-1002-1', status: 'fulfilled' }],
  },
  {
    id: '1003',
    name: '#1003',
    status: 'partial',
    createdAt: '2026-06-22T14:15:00.000Z',
    total: { amount: '58.50', currency: 'USD' },
    lineItems: [
      { id: 'li-1003-1', title: 'USB-C Cable', quantity: 2, sku: 'SKU-CABLE' },
      { id: 'li-1003-2', title: 'Laptop Stand', quantity: 1, sku: 'SKU-STAND' },
    ],
    fulfillmentUnits: [
      { id: 'fu-1003-1', status: 'fulfilled' },
      { id: 'fu-1003-2', status: 'unfulfilled' },
    ],
  },
];
