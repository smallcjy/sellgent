import type { Order } from '../../domain/order.js';
import type { OrderStore } from '../../domain/orderStore.js';
import type { OperationLogEntry } from '../../logging/operationLog.js';
import { withRetry, type RetryConfig } from '../../llm/retry.js';
import { UnknownWriteError } from '../writeOutcome.js'; // 中性位置（§4.1），与商品线共用三态
import { gqlPost, type FetchFn } from './graphqlClient.js';
import { toGid } from './gid.js';
import {
  ORDERS_QUERY,
  ORDER_QUERY,
  FULFILLMENT_MUTATION,
  ordersQueryString,
  extractOrder,
  fulfillVars,
} from './orderGid.js';
import {
  classifyShopifyRead,
  classifyShopifyReadList,
  classifyShopifyWrite,
  throwRetryableNetwork,
  PartialFetchError,
  isAuthError,
} from './errors.js';
import { CostThrottle, type Clock } from './costThrottle.js';
import { parseCost } from './cost.js';
import type { OrderStatus } from '../../domain/order.js';

/**
 * Shopify 订单适配器（v0.3.2，§4.2）—— 实现 OrderStore 契约：读走真实 GraphQL query，
 * 写（履约）走真实 mutation。与 ShopifyAdapter（商品线）同源，复用同一套基础设施，零新增三态代码：
 *   - 读经 withRetry（读幂等安全）+ classifyShopifyRead（rootField='order'）；
 *   - 列表经 CostThrottle 游标分页 + classifyShopifyReadList（rootField='orders'），
 *     中途彻底失败抛 PartialFetchError（绝不静默半量当全量，不变量 7）；
 *   - 写【不】进 withRetry：超时 / 网络断抛 UnknownWriteError（可能已生效，绝不自动重发，不变量 6）；
 *     userErrors / 顶层 errors → failed（classifyShopifyWrite，与商品线字节复用）。
 *
 * 履约不可逆（不变量 1 / NF-1.2）：isReversible 对 fulfill_order 条目恒 false——发货无法撤销
 * （逆向 = fulfillmentCancel = 新写，非 undo）。GraphQL 文档 / variables / 状态映射由 orderGid.ts
 * 确定性翻译，LLM 不碰（大脑不做手，需求 §2.1）。
 */

export interface ShopifyOrderAdapterOptions {
  shop: string; // <shop>.myshopify.com
  accessToken: string; // 只在 gqlPost 组头时用，绝不日志化（NF-3.1）
  apiVersion: string; // 如 '2026-04'
  timeoutMs: number; // 读超时
  writeTimeoutMs?: number; // 写超时（可独立于读；缺省回退读超时）
  retry: RetryConfig; // 复用 RetryConfig，只用于读（写不进退避）
  fetchFn?: FetchFn; // 测试注入 stub
  /** 只读列表限流 / 分页配置（写路径不引用，不变量 1）。 */
  rateLimit?: { estimatedListPageCost: number; maxBackoffMs: number };
  pagination?: { defaultPageSize: number };
  /** 脱敏进度回调（只带页码 / 退避态，绝不带 cursor / cost / token，NF-4.1）。 */
  onProgress?: (info: OrderProgressInfo) => void;
  clock?: Clock; // 测试注入 fake clock（cost 退避不真 sleep）
  /** 分页中途网络断的有界重试上限。缺省 3。 */
  maxPageNetworkRetries?: number;
  /**
   * token 续期回调（v0.4.1，§4.4）：签名对齐商品线 `ShopifyAdapterOptions.renewToken`
   * （`adapter.ts:66`）。装配注入（调 fetchShopifyToken + 写回 env），返回新 accessToken。
   * 只被读方法（queryOrder / paginateAll）调用；缺省 → 不续期，鉴权失败直接归 failed（向后兼容）。
   * 写方法（fulfillOrder / mutate）物理上不引用它（不变量 1/2，NF-1.1 / NF-1.2）。
   */
  renewToken?: () => Promise<string>;
}

/** 脱敏进度信息（沿用商品线形态，NF-4.1）。 */
export type OrderProgressInfo =
  | { kind: 'page'; page?: number }
  | { kind: 'throttled'; page?: number }
  | { kind: 'page_retry'; page?: number }
  | { kind: 'token_renew' };

export class ShopifyOrderAdapter implements OrderStore {
  // v0.4.1：由 readonly 改为可变（续期后更新，对齐商品线 adapter.ts:88）。
  private accessToken: string;

  constructor(private readonly opts: ShopifyOrderAdapterOptions) {
    this.accessToken = opts.accessToken;
  }

  private get url(): string {
    return `https://${this.opts.shop}/admin/api/${this.opts.apiVersion}/graphql.json`;
  }

  /**
   * 列订单（§4.2）：状态 / 时间过滤下推平台（ordersQueryString），游标分页拉全量。
   * 分页 / 限流 / cursor 全藏实现内，签名零平台细节（不变量 5）。中途彻底失败 → PartialFetchError（不变量 7）。
   */
  async listOrders(options: { status?: OrderStatus; since?: string; limit?: number } = {}): Promise<Order[]> {
    const query = ordersQueryString(options);
    const nodes = await this.paginateAll(query);
    const orders = nodes.map(extractOrder);
    // limit 是领域上界（可选）：拉全后截断（订单集下推过滤已收窄，截断只作最终上界，不影响正确性）。
    return typeof options.limit === 'number' && options.limit >= 0 ? orders.slice(0, options.limit) : orders;
  }

  /** 按 id 查订单（§4.2）：经 withRetry（读幂等安全）；查不到 / 缺字段 → null（安全态，NF-2.4）。 */
  async getOrder(id: string): Promise<Order | null> {
    const node = await this.queryOrder(id);
    return node ? extractOrder(node) : null;
  }

  /**
   * 履约一个订单 / 履约单元（§4.2，不变量 1 / 6）—— 被调用即已过确认门（时序由 loop.ts 保证，适配器不自检）。
   *
   * 省略 fulfillmentUnitId = 履约首个单元；否则按 id 定位。找不到单元 → failed（明确失败，不静默）。
   * 已履约 / 已取消 → failed（幂等拒绝：再履约 = 重复发货，不变量 6）。写走 mutate（不进 withRetry）：
   * 超时 → UnknownWriteError（可能已发货，绝不自动重发）。成功后回读真实平台态作 after（不变量 6）。
   */
  async fulfillOrder(orderId: string, fulfillmentUnitId?: string): Promise<Order> {
    const order = await this.requireOrder(orderId); // 履约前订单须存在
    const units = order.fulfillmentUnits ?? [];
    const unit = fulfillmentUnitId ? units.find((u) => u.id === fulfillmentUnitId) : units[0];
    if (!unit) throw new Error(`No fulfillment unit found for order: ${orderId}`); // → failed
    if (unit.status === 'fulfilled' || unit.status === 'cancelled')
      throw new Error(`Order ${orderId} unit already ${unit.status}; cannot fulfill.`); // 幂等拒绝 → failed（不变量 6）
    await this.mutate(FULFILLMENT_MUTATION, fulfillVars(unit.id)); // 与商品写同一写通路：userErrors→failed / 超时→UnknownWriteError
    return await this.requireGetOrder(orderId); // 回读真实平台态作 after（不变量 6）
  }

  /** reset 对真实 dev store 无意义（不批量重置真实数据；dev store 整体重置走 Shopify 后台）。抛错（与 ShopifyAdapter 一致）。 */
  async reset(): Promise<void> {
    throw notSupported();
  }

  /**
   * 可逆性判定（§4.2 / NF-1.2 / 不变量 1）：履约条目**恒不可逆**——发货无法撤销
   * （逆向 = fulfillmentCancel = 一次新写，非 undo）。其余订单写（如加备注）默认可逆。
   */
  isReversible(entry: OperationLogEntry): boolean {
    if (entry.toolCall.name === 'fulfill_order') return false; // 履约绝不可逆（不变量 1）
    return true;
  }

  // ── 内部：读 / 分页 / 写（镜像 ShopifyAdapter 的私有实现，复用同一分类器与三态）──────────

  /**
   * 单订单读（经 withRetry，读幂等安全）：返回原始 order 节点或 null（安全态）。
   *
   * v0.4.1 token 续期（§4.4 / NF-1.3）：逐字节复用商品线 `queryProduct` 的
   * `renewedThisCall` 结构（`adapter.ts:299-319`）——顶层鉴权失败 + 注入了 renewToken +
   * 本次读未续期过 → 调 renewToken 重取 token，用新 token 重试本次读（读幂等安全）。
   * 续期不可用 / 失败 → 透传原鉴权错（内核归 failed + 提示）。单次读只续期一次（防死循环，不变量 3）。
   */
  private async queryOrder(id: string): Promise<unknown | null> {
    let renewedThisCall = false; // 单次 queryOrder 调用只续期一次
    return withRetry(async () => {
      try {
        return await this.queryOrderOnce(id);
      } catch (err) {
        if (isAuthError(err) && this.opts.renewToken && !renewedThisCall) {
          renewedThisCall = true;
          this.opts.onProgress?.({ kind: 'token_renew' }); // "Renewing Shopify access token…"（脱敏，NF-4.1）
          try {
            this.accessToken = await this.opts.renewToken(); // 新 token 只进内存 + env，不日志化
          } catch {
            throw err; // 续期失败 → 透传原鉴权错（内核归 failed + 提示）
          }
          return await this.queryOrderOnce(id); // 用新 token 重试本次读
        }
        throw err; // 非鉴权 / 无续期能力 / 已续期过 → 透传（归 failed / 重试）
      }
    }, this.opts.retry);
  }

  /** 单次读 query（不含续期，供 queryOrder 续期前后各调一次）。 */
  private async queryOrderOnce(id: string): Promise<unknown | null> {
    let res;
    try {
      res = await gqlPost(
        this.url,
        { query: ORDER_QUERY, variables: { id: toGid(id, 'Order') } }, // 确定性翻译，LLM 不碰
        { token: this.accessToken, timeoutMs: this.opts.timeoutMs, fetchFn: this.opts.fetchFn },
      );
    } catch (err) {
      throwRetryableNetwork(err); // 网络层 → 可重试退避（脱敏，不透出底层错误）
    }
    const parsed = classifyShopifyRead(res!.status, res!.body, 'order'); // 双层错误 → {product:node} | 抛分类错误
    return parsed.product; // 空 / 缺字段 → null（安全态，不写不猜）
  }

  /**
   * 游标分页拉全量订单（NF-3.1 / 不变量 7）：逐页拉至 hasNextPage=false，cursor 严格承接。
   * 每页前 acquire（主动节流）、后 observe（更新水位）；命中 THROTTLED → 退避重试本页（读幂等）；
   * 某页经有界重试仍彻底失败 → 抛 PartialFetchError（绝不静默半量当全量，不变量 7）。
   *
   * v0.4.1 token 续期（§4.4 / NF-1.3）：每页独立 `renewedThisPage` 只续期一次（防死循环，
   * 与 queryOrder 同构）；续期后仍鉴权失败 → 透传 → 走既有 PartialFetchError 路径（不变量 7 复用）。
   */
  private async paginateAll(query: string | undefined): Promise<unknown[]> {
    const throttle = new CostThrottle({
      estimatedPageCost: this.opts.rateLimit?.estimatedListPageCost ?? 50,
      maxBackoffMs: this.opts.rateLimit?.maxBackoffMs ?? 30_000,
      clock: this.opts.clock,
    });
    const first = this.opts.pagination?.defaultPageSize ?? 50;
    const out: unknown[] = [];
    let after: string | null = null;
    let page = 0;
    const maxNetworkRetries = this.opts.maxPageNetworkRetries ?? 3;
    const maxThrottleRetries = 5;

    for (;;) {
      page++;
      this.opts.onProgress?.({ kind: 'page', page }); // "Fetching orders (page N)…"（脱敏，无 cursor）
      let netRetries = 0;
      let throttleRetries = 0;
      let pageOk = false;
      let renewedThisPage = false; // 单页只续期一次（防死循环，不变量 3）

      for (;;) {
        await throttle.acquire(); // 发前主动节流（NF-3.3）
        let res;
        try {
          res = await gqlPost(
            this.url,
            { query: ORDERS_QUERY, variables: { first, after, query, sortKey: 'CREATED_AT' } },
            { token: this.accessToken, timeoutMs: this.opts.timeoutMs, fetchFn: this.opts.fetchFn },
          );
        } catch {
          // 网络层失败：独立计数有界重试（读幂等安全）。耗尽 → PartialFetchError（脱敏，noun=orders）。
          if (netRetries++ < maxNetworkRetries) {
            this.opts.onProgress?.({ kind: 'page_retry', page });
            await throttle.backoffFor(null);
            continue;
          }
          throw new PartialFetchError(out.length, page, 'orders');
        }
        // 临时诊断（SHOPIFY_DEBUG）：镜像商品线，打印本页原始响应，脱敏 token，定位订单空列表根因。关闭时零影响。
        if (process.env.SHOPIFY_DEBUG) {
          const safe = res.body.replace(/shp[a-z]{2}_[A-Za-z0-9]+/g, 'shp**_REDACTED');
          process.stderr.write(
            `\n[SHOPIFY_DEBUG] orders list page=${page} status=${res.status} body(0..800)=\n${safe.slice(0, 800)}\n`,
          );
        }
        throttle.observe(parseCost(res.body)); // 据 extensions.cost 更新本地水位（缺字段 → null 降级，NF-3.5）
        let parsed;
        try {
          parsed = classifyShopifyReadList(res.status, res.body, 'orders'); // throttled / 成功页；auth / 语法 / 5xx 抛
        } catch (err) {
          // 鉴权失败 + 有 renewToken + 本页未续期过 → 续期后重试本页一次（读幂等安全，NF-1.3）。
          if (isAuthError(err) && this.opts.renewToken && !renewedThisPage) {
            renewedThisPage = true;
            this.opts.onProgress?.({ kind: 'token_renew' });
            try {
              this.accessToken = await this.opts.renewToken();
            } catch {
              throw new PartialFetchError(out.length, page, 'orders'); // 续期失败 → 透传为分页失败（不变量 7）
            }
            continue; // 用新 token 重试本页
          }
          if (process.env.SHOPIFY_DEBUG) {
            process.stderr.write(`\n[SHOPIFY_DEBUG] orders classify threw: ${err instanceof Error ? err.message : String(err)}\n`);
          }
          throw new PartialFetchError(out.length, page, 'orders'); // 顶层不可重试错 → 立即失败为 PartialFetchError
        }
        if (parsed.throttled) {
          this.opts.onProgress?.({ kind: 'throttled', page });
          if (throttleRetries++ < maxThrottleRetries) {
            await throttle.backoffFor(parseCost(res.body));
            continue;
          }
          throw new PartialFetchError(out.length, page, 'orders'); // 退避耗尽仍 THROTTLED → 明确失败
        }
        for (const node of parsed.nodes) out.push(node); // 成功页累加原始节点（extractOrder 缺字段安全降级）
        after = parsed.hasNextPage ? parsed.endCursor : null;
        pageOk = true;
        break;
      }

      if (!pageOk) throw new PartialFetchError(out.length, page, 'orders'); // 兜底（理论不可达，防御）
      if (after == null) break; // hasNextPage=false → 拉全，正常结束
    }
    return out; // 全量；中途彻底失败已抛 PartialFetchError（不静默半量，不变量 7）
  }

  /**
   * GraphQL mutation 发送（不变量 6 / NF-1.3）：JSON POST → 双层错误 → 三态。
   * 关键：mutation【不】进 withRetry——超时 / 网络断抛 UnknownWriteError（可能已发货，绝不自动重发）。
   * 与商品线 mutate 字节等价（复用 classifyShopifyWrite，零新增三态代码）。
   */
  private async mutate(doc: string, variables: Record<string, unknown>): Promise<void> {
    let res;
    try {
      res = await gqlPost(this.url, { query: doc, variables }, {
        token: this.accessToken,
        timeoutMs: this.opts.writeTimeoutMs ?? this.opts.timeoutMs,
        fetchFn: this.opts.fetchFn,
      });
    } catch {
      // 超时 / 网络断 = 写已发出但响应未达 → unknown（不变量 6 / NF-1.4）。绝不重试。
      // 不透出底层错误对象（可能含 url / 凭证片段），只给脱敏文案（NF-3.1）。
      throw new UnknownWriteError('Write may or may not have taken effect (network/timeout)');
    }
    const outcome = classifyShopifyWrite(res.status, res.body); // 双层错误 → 三态
    if (outcome.status === 'executed') return; // 真实生效（userErrors 空 + 期望字段）
    if (outcome.status === 'unknown') throw new UnknownWriteError(outcome.reason); // 响应畸形等
    throw new Error(outcome.reason); // failed：userErrors / 顶层 errors / THROTTLED
  }

  /** 查订单，查不到抛错（履约前订单须存在）。 */
  private async requireOrder(id: string): Promise<Order> {
    const order = await this.getOrder(id);
    if (!order) throw new Error(`Order not found: ${id}`);
    return order;
  }

  /** 回读真实平台订单值（写 after，不变量 6）。查不到抛错（写后订单消失属异常）。 */
  private async requireGetOrder(id: string): Promise<Order> {
    const order = await this.getOrder(id);
    if (!order) throw new Error(`Order not found after write: ${id}`);
    return order;
  }
}

function notSupported(): Error {
  return new Error('Real Shopify store reset is not supported (use the Shopify admin to reset a dev store).');
}
