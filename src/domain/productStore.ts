import type { Product } from './product.js';
import type { OperationLogEntry } from '../logging/operationLog.js';

/**
 * 商品操作接口 —— 唯一一条平台适配边界（NF-5.1）。
 *
 * **@contractFrozen v0.3.0 (2026-06-29)** —— 平台无关执行层契约已冻结。
 *
 * Mock 与 ShopifyAdapter 是其实现；换平台时，改动只落在该接口的实现内，
 * 内核与工具定义不动。接口里不出现任何平台特有字段（NF-5.2）。
 *
 * 稳定面（冻结目标，需求 §2.0 / §2.3）：方法集 get / list / setPrice / setStock /
 * adjustStock / reset / isReversible? + 参数类型 + 返回类型 + 错误语义 + 三态约定 +
 * 可逆性语义。以 Shopify（GraphQL / token / cost 漏桶 / userErrors / cursor 分页）+
 * Mock（内存）两异构实现，加设计期对 ERP 式 form / MD5 / HTTP-status 协议形态的交叉验证，
 * 联合证明「无平台渗漏且对两种截然不同的协议形态都成立」。
 *
 * 三态约定（写操作）：写成功 → 返回更新后 Product（executed）；平台业务拒绝 / 鉴权 / 参数 →
 * 抛 Error（failed）；超时 / 网络断 → 抛 UnknownWriteError（unknown，可能已生效，绝不自动重发）。
 * 各态不跨越；内核不感知平台错误码（错误码归类是实现细节）。
 *
 * 变更规则（需求 §2.3）：① 已有方法签名向后兼容（不删不改）；② 扩展用 `?` 可选方法或
 * 新增方法，不破坏已有实现；③ 任何扩展须有新异构平台实现支撑（防单平台经验渗漏）。
 * 不承诺：具体实现（ShopifyAdapter / MockProductStore）内部 API、Config 参数名、
 * CLI 进度文案、任何 src/platform/shopify/ 内部结构。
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
   * 批量读（v0.2.2 新增，平台无关，NF-2.2 / §6 定档）。
   *
   * 不传 ids = 拉全量商品；传 ids = 批量读指定商品。分页 / 限流 / 并发等平台脏细节
   * 藏实现内——签名绝不出现 cursor / cost / pageSize / 并发度（不变量 2）。
   * 拉不全（分页中途彻底失败）抛错（如 PartialFetchError），绝不静默半量当全量（不变量 4）。
   *
   * Mock 用内存一次返回全部 / 按 ids 过滤（无真实限流 / 分页，逻辑空转）；
   * ShopifyAdapter 用游标分页（无 ids）/ 动态并发批量读（有 ids）。
   */
  list(options?: { ids?: string[] }): Promise<Product[]>;

  /**
   * 一条已执行写是否可被逆向回滚（v0.1.2 可选方法，NF-1.5 / 实现计划 §4.5）。
   *
   * 适配器最懂平台语义，是可逆性真相源——回滚服务构造逆向写前调用此方法，
   * 不可逆则记 refused + 跳过，绝不伪造逆向写写出错误状态（不变量 6）。
   *
   * 可选：未实现的实现（如 MockProductStore）视为恒可逆（向后兼容，不变量 7）。
   * ShopifyAdapter 的改价 / 改库存默认可逆；真实不可逆操作（已发货等）留冒烟期按语义核实。
   */
  isReversible?(entry: OperationLogEntry): boolean;
}
