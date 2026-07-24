import type { Product, ProductDraft } from './product.js';
import type { OperationLogEntry } from '../logging/operationLog.js';

/**
 * 商品操作接口 —— 唯一一条平台适配边界。
 *
 * **@contractFrozen v0.3.0 (2026-06-29)** —— 平台无关执行层契约已冻结。
 *
 * Mock 与 ShopifyAdapter 是其实现；换平台时，改动只落在该接口的实现内，
 * 内核与工具定义不动。接口里不出现任何平台特有字段。
 *
 * 稳定面（冻结目标）：方法集 get / list / setPrice / setStock /
 * adjustStock / reset / isReversible? + 参数类型 + 返回类型 + 错误语义 + 三态约定 +
 * 可逆性语义。以 Shopify（GraphQL / token / cost 漏桶 / userErrors / cursor 分页）+
 * Mock（内存）两异构实现，加设计期对 ERP 式 form / MD5 / HTTP-status 协议形态的交叉验证，
 * 联合证明「无平台渗漏且对两种截然不同的协议形态都成立」。
 *
 * 三态约定（写操作）：写成功 → 返回更新后 Product（executed）；平台业务拒绝 / 鉴权 / 参数 →
 * 抛 Error（failed）；超时 / 网络断 → 抛 UnknownWriteError（unknown，可能已生效，绝不自动重发）。
 * 各态不跨越；内核不感知平台错误码（错误码归类是实现细节）。
 *
 * 变更规则：① 已有方法签名向后兼容（不删不改）；② 扩展用 `?` 可选方法或
 * 新增方法，不破坏已有实现；③ 任何扩展须有新异构平台实现支撑（防单平台经验渗漏）。
 * 不承诺：具体实现（ShopifyAdapter / MockProductStore）内部 API、Config 参数名、
 * CLI 进度文案、任何 src/platform/shopify/ 内部结构。
 *
 * **变更记录 @v0.5.1**：执行变更规则第二条，新增 `create` 方法（商品域第一个「创造」而非
 * 「修改」的写方法）。已有 7 个方法签名 git diff 为零；`isReversible` 签名不变，但其**实现体**
 * 对 create 类 `OperationLogEntry` 新增判定分支（返回 `false`）——这是为新增语义补全判定，
 * 不是修改既有条目的既有行为。`create` 引入的写安全语义重定义（无 before 用可区分标记、默认
 * 不可回滚、三态重解 unknown 绝不自动重发）详见 `ProductDraft`（`product.ts`）与 `create`
 * 方法自身 JSDoc。本版契约**扩展但不重新冻结**，重新冻结留 v0.6.4（路线收口段）。
 *
 * **变更记录 @v0.6.0**：执行变更规则第二条，新增 `close?` / `ensureSession?` 可选方法（浏览器
 * 执行机制下的生命周期管理）。已有 7+1 方法签名 git diff 为零；两新方法均可选（TypeScript `?`），
 * 已有实现（Shopify API 执行机制）不提供仍满足契约——API 机制无显式 session 过期、无需主动关闭。
 * 本版契约**扩展但不重新冻结**，重新冻结留 v0.6.4（路线收口段）。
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

  /** 重置到初始种子数据，支持可重复验证。 */
  reset(): Promise<void>;

  /**
   * 批量读。不传 ids = 拉全量商品；传 ids = 批量读指定商品。分页 / 限流 / 并发等平台脏细节
   * 藏实现内——签名绝不出现 cursor / cost / pageSize / 并发度。
   * 拉不全（分页中途彻底失败）抛错（如 PartialFetchError），绝不静默半量当全量。
   *
   * Mock 用内存一次返回全部 / 按 ids 过滤（无真实限流 / 分页，逻辑空转）；
   * ShopifyAdapter 用游标分页（无 ids）/ 动态并发批量读（有 ids）。
   */
  list(options?: { ids?: string[] }): Promise<Product[]>;

  /**
   * 一条已执行写是否可被逆向回滚（可选方法）。
   *
   * 适配器最懂平台语义，是可逆性真相源——回滚服务构造逆向写前调用此方法，
   * 不可逆则记 refused + 跳过，绝不伪造逆向写写出错误状态。
   *
   * 可选：未实现的实现（如 MockProductStore）视为恒可逆（向后兼容）。
   * ShopifyAdapter 的改价 / 改库存默认可逆；真实不可逆操作（已发货等）留冒烟期按语义核实。
   */
  isReversible?(entry: OperationLogEntry): boolean;

  /**
   * 创建商品（本域第一个「创造」而非「修改」的写操作）。
   *
   * 与其他写/读方法的关键差异——「无 before」：调用前不存在任何可读的 `current`
   * 实体（`create_product` 工具的 `loadCurrent` 恒返回 `undefined`），这不是异常，是
   * 创造场景的正常前提。三态语义相应重新解释：
   * - **executed**：平台成功建出商品，返回含平台分配 `id` 的完整 `Product`（与其他写
   *   方法的 executed 语义同构：返回更新后 Product）。
   * - **failed**：平台业务拒绝（如 userErrors：非法属性组合、重复 SKU 等）或入参未通过
   *   前置确定性校验，抛 `Error`；**不产生任何残留实体**（不是"部分创建"）。
   * - **unknown**：超时 / 网络断，抛 `UnknownWriteError`。与其他写方法的 unknown 语义
   *   有一处加重：调用方**绝不能自动重发**——重发创建请求的风险是「重复建品」，比价格
   *   / 库存重发（至多把值再设成同一个数）更重。
   *
   * 可逆性：`isReversible` 对 create 类条目恒返回 `false`——撤销一次创建等价于删除已
   * 发布实体，是另一个独立高危写操作，不能由回滚机制隐式代为执行。
   *
   * 入参校验：实现应在发出任何平台请求前完成确定性校验（标题非空、价格非负等），
   * 校验失败直接抛 `Error`（failed），不产生网络调用、不可能落入 unknown。
   */
  create(draft: ProductDraft): Promise<Product>;

  /**
   * 关闭 store 并释放资源（v0.6.0 可选）。
   *
   * **用途**：浏览器执行机制下，关闭浏览器窗口、清理临时文件、断开连接。
   * API 执行机制下（Shopify），可不实现（无需显式关闭）。
   *
   * **语义**：
   * - 调用后该 store 实例不再可用（后续调用已有方法行为未定义）。
   * - 幂等：重复调用不抛错。
   * - 不保证 session 持久化（session 由实现管理）。
   *
   * **错误**：关闭失败可抛错，但不影响后续程序运行（已关闭资源不可恢复）。
   */
  close?(): Promise<void>;

  /**
   * 确保 session 有效（v0.6.0 可选）。
   *
   * **用途**：浏览器执行机制下，检查 session 是否过期、是否需要重新登录。
   * API 执行机制下（Shopify token），可不实现（token 续期走既有 renewToken）。
   *
   * **语义**：
   * - 若 session 有效，静默返回。
   * - 若 session 过期 / 无效，抛错提示 "Session expired, please re-login"
   *   （本版不做自动登录，留 v0.6.3）。
   *
   * **调用时机**：上层可在长时间空闲后、或写操作前调用；也可不调用（由 get/setPrice
   * 等方法内部自行检测 session，失败时抛错）。本版定义契约签名，不要求实际检查逻辑。
   */
  ensureSession?(): Promise<void>;
}
