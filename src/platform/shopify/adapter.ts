import type { Product, ProductDraft } from '../../domain/product.js';
import type { ProductStore } from '../../domain/productStore.js';
import type { OperationLogEntry } from '../../logging/operationLog.js';
import { debugLog } from '../../logging/debug.js';
import { withRetry, type RetryConfig } from '../../llm/retry.js';
import { UnknownWriteError } from '../writeOutcome.js';
import { randomUUID } from 'node:crypto'; // 用于生成 idempotencyKey
import { gqlPost, type FetchFn } from './graphqlClient.js';
import {
  toGid,
  fromGid,
  extractVariants,
  resolveWriteRef,
  resolveRawWriteRef,
  parseQualifiedId,
  priceVars,
  stockVars,
  listVars,
  draftToProductSetInput,
  extractCreatedProductId,
  extractDefaultLocationId,
  PRODUCT_QUERY,
  PRICE_MUTATION,
  STOCK_MUTATION,
  PRODUCT_SET_MUTATION,
  LOCATIONS_QUERY,
  LIST_QUERY,
} from './gid.js';
import {
  classifyShopifyRead,
  classifyShopifyWrite,
  classifyShopifyReadList,
  throwRetryableNetwork,
  isAuthError,
  PartialFetchError,
} from './errors.js';
import { CostThrottle, type Clock } from './costThrottle.js';
import { parseCost } from './cost.js';
import { runReadBatch } from './readBatch.js';
import { reconcile, type PendingReconcile, type ReconcileOutcome } from './reconcile.js';

/**
 * Shopify 适配器 —— 实现 ProductStore 契约：读 + 写均走真实 GraphQL HTTP。
 *
 * 读路径走 query（经 withRetry，读幂等安全）；写方法（setPrice/setStock/adjustStock）走
 * mutation——但写【不】进 withRetry：超时 / 网络断抛 UnknownWriteError（可能已生效，绝不自动
 * 重发）。写只发生在内核确认通过之后（由 loop.ts 调用时序保证，适配器不自检）。GraphQL 文档 /
 * variables 由确定性代码翻译（gid.ts），LLM 不碰。
 */

export interface ShopifyAdapterOptions {
  shop: string; // <shop>.myshopify.com
  accessToken: string; // 只用于组装请求头，绝不日志化
  apiVersion: string; // 如 '2026-04'
  timeoutMs: number; // 读超时
  writeTimeoutMs?: number; // 写超时（可独立于读；缺省回退读超时）
  retry: RetryConfig; // 只用于读路径退避重试（写不进重试）
  fetchFn?: FetchFn; // 测试注入 stub
  // ── 只读批量限流 / 分页配置（写路径不引用）──────────────────────
  rateLimit?: { estimatedListPageCost: number; maxReadConcurrency: number; maxBackoffMs: number };
  pagination?: { defaultPageSize: number; variantsFirst?: number; levelsFirst?: number };
  /** 进度回调；只带页码 / 「限流中」/ 续期 / 对账状态，绝不带 cursor / cost / token。 */
  onProgress?: (info: ProgressInfo) => void;
  clock?: Clock; // 测试注入 fake clock（cost 节流退避不真 sleep）
  // ── 以下硬化全收在适配器内，内核 / 写路径零改动 ──────────
  /**
   * token 续期回调：装配注入（调 fetchShopifyToken + 写回 env），返回新 accessToken。
   * 缺省 → 不续期，鉴权失败直接归 failed。
   * 只施于读路径（读幂等安全）；写路径鉴权失败仍归 failed，绝不续期重发。
   */
  renewToken?: () => Promise<string>;
  /**
   * 对账留痕回调：对账收敛后追加一条 reconciliation 条目到 OperationLog（append-only）。
   * 缺省 → 不留痕（仍出队 + 进度提示）。绝不在此发起任何写。
   */
  appendReconcile?: (info: { reconciledOf: string; status: ReconcileOutcome }) => Promise<void>;
  /**
   * 分页中途网络断的有界重试上限。缺省 3。与 cost THROTTLED 退避独立计数。
   */
  maxPageNetworkRetries?: number;
}

/** 脱敏进度信息：只带页码 / 状态，不带敏感数据。 */
export type ProgressInfo =
  | { kind: 'page'; page?: number }
  | { kind: 'throttled'; page?: number }
  | { kind: 'page_retry'; page?: number } // 分页中途网络断，重试中
  | { kind: 'token_renew' } // token 续期中
  | { kind: 'reconcile'; outcome?: ReconcileOutcome }; // 对账收敛

export class ShopifyAdapter implements ProductStore {
  /** 运行期 token（续期成功后更新；初值取构造注入）。绝不日志化。 */
  private accessToken: string;
  /** 进程内待对账队列：写命中 unknown 时排入，下次读同 id 消化。 */
  private readonly pendingReconciles = new Map<string, PendingReconcile>();

  constructor(private readonly opts: ShopifyAdapterOptions) {
    this.accessToken = opts.accessToken;
  }

  private get url(): string {
    return `https://${this.opts.shop}/admin/api/${this.opts.apiVersion}/graphql.json`;
  }

  /** variant / location 拉取页大小（缺省偏小保守；超大集分页拉全留冒烟验证）。 */
  private get variantsFirst(): number {
    return this.opts.pagination?.variantsFirst ?? 1;
  }
  private get levelsFirst(): number {
    return this.opts.pagination?.levelsFirst ?? 1;
  }

  /**
   * 读：契约签名与 Mock 完全一致。查不到返回 null（安全态）。经 withRetry（读幂等安全）。
   *
   * 解析多 variant / 多 location 组装 Product.variants；限定 id 时 price/stock
   * 取「该 variant@该 location」的值——使 gate 读到的 current.price/stock 就是写目标粒度的值。
   */
  async get(id: string): Promise<Product | null> {
    const q = parseQualifiedId(id);
    const node = await this.queryProduct(q.productId);
    const result = node ? mapToProduct(q.productId, node, q) : null;
    await this.reconcileIfPending(q.productId, result); // 对账消化（只读触发，绝不发写）
    return result;
  }

  /**
   * 批量读（平台无关签名）：无 ids → 游标分页拉全量；有 ids → 动态并发批量读。
   * cursor / cost / 并发度全藏此处，不外泄到契约。读幂等安全，cost 节流 / 背压只施于读路径
   * （写路径 mutate 不引用 CostThrottle / runReadBatch）。
   */
  async list(options?: { ids?: string[] }): Promise<Product[]> {
    const throttle = new CostThrottle({
      estimatedPageCost: this.opts.rateLimit?.estimatedListPageCost ?? 50,
      maxBackoffMs: this.opts.rateLimit?.maxBackoffMs ?? 30_000,
      clock: this.opts.clock,
    });
    if (options?.ids) {
      // 批量读指定：复用单笔 get（已含 withRetry 网络退避）+ 动态并发池。节流只施于读。
      return runReadBatch(
        options.ids,
        async (id) => {
          await throttle.acquire(); // 发请求前主动节流，只读安全
          return this.get(id);
        },
        throttle,
        { maxConcurrency: this.opts.rateLimit?.maxReadConcurrency ?? 1 },
      );
    }
    return this.paginateAll(throttle).then(async (all) => {
      // 拉全量也算「读到同一商品」，对命中待对账队列的 id 比对收敛。
      if (this.pendingReconciles.size > 0) {
        const byId = new Map(all.map((p) => [p.id, p]));
        for (const id of [...this.pendingReconciles.keys()]) {
          await this.reconcileIfPending(id, byId.get(id) ?? null);
        }
      }
      return all;
    });
  }

  /**
   * 游标分页拉全量：逐页拉至 hasNextPage=false，cursor 严格承接，结果累加不丢不重。
   * 每页前 acquire（主动节流）、后 observe（更新水位）；命中 THROTTLED → backoffFor 退避重试本页（读幂等）；
   * 某页经有界重试仍彻底失败 → 抛 PartialFetchError（绝不把拿到的半量数据当全量返回）。
   */
  private async paginateAll(throttle: CostThrottle): Promise<Product[]> {
    const first = this.opts.pagination?.defaultPageSize ?? 50;
    const out: Product[] = [];
    let after: string | null = null;
    let page = 0;
    const maxNetworkRetries = this.opts.maxPageNetworkRetries ?? 3;
    const maxThrottleRetries = 5; // cost THROTTLED 退避上限

    for (;;) {
      page++;
      this.opts.onProgress?.({ kind: 'page', page }); // 脱敏进度："Fetching products (page N)…"，不带 cursor
      // 网络重试 / cost 退避独立计数，两路径互不干扰
      let netRetries = 0;
      let throttleRetries = 0;
      let pageOk = false;

      for (;;) {
        await throttle.acquire(); // 发请求前主动节流
        let res;
        try {
          res = await gqlPost(
            this.url,
            {
              query: LIST_QUERY,
              variables: listVars(first, after, this.variantsFirst, this.levelsFirst),
            },
            { token: this.accessToken, timeoutMs: this.opts.timeoutMs, fetchFn: this.opts.fetchFn },
          );
        } catch {
          // 网络层失败（ECONNRESET / timeout）：独立计数有界重试（读幂等安全）。
          // 耗尽 → PartialFetchError（已拉 out.length 个，脱敏）。
          if (netRetries++ < maxNetworkRetries) {
            this.opts.onProgress?.({ kind: 'page_retry', page }); // "Network hiccup, retrying page N…"
            await throttle.backoffFor(null);
            continue;
          }
          throw new PartialFetchError(out.length, page); // 只带计数 / 页码，不带 cursor / 底层错误
        }
        // 诊断日志（DEBUG_ENABLED，遗留别名 SHOPIFY_DEBUG）：打印本页原始响应定位空列表根因。
        // token 脱敏由 debugLog 统一负责；关闭时 debugLog 内部直接 return，零影响。
        debugLog(`list page=${page} status=${res.status} body(0..800)=\n${res.body.slice(0, 800)}`);
        throttle.observe(parseCost(res.body)); // 据 extensions.cost 更新本地水位（缺字段 → null 降级）
        let parsed;
        try {
          parsed = classifyShopifyReadList(res.status, res.body); // throttled / 成功页；auth / 语法 / 5xx 抛
        } catch {
          // 顶层 auth / 语法 / 5xx 不可重试 → 立即失败为 PartialFetchError（不死循环，不把半量当全量）。
          // 5xx 此处不再退避——分页中途 5xx 罕见且不宜久拖。
          throw new PartialFetchError(out.length, page);
        }
        if (parsed.throttled) {
          // 命中 THROTTLED → 据 throttleStatus 退避后重试本页，不中断整批。
          this.opts.onProgress?.({ kind: 'throttled', page }); // "Rate limited, backing off…"
          if (throttleRetries++ < maxThrottleRetries) {
            await throttle.backoffFor(parseCost(res.body));
            continue;
          }
          throw new PartialFetchError(out.length, page); // 退避耗尽仍 THROTTLED → 明确失败
        }
        // 成功页：累加节点（缺字段安全降级）。
        for (const node of parsed.nodes) {
          out.push(mapNodeToProduct(node));
        }
        after = parsed.hasNextPage ? parsed.endCursor : null;
        pageOk = true;
        break;
      }

      if (!pageOk) throw new PartialFetchError(out.length, page); // 理论不可达，防御性兜底
      if (after == null) break; // hasNextPage=false → 拉全，正常结束
    }
    return out; // 全量；中途彻底失败已抛 PartialFetchError
  }

  /**
   * 改价真实写（调用时点已过确认门）。绝对设值。成功→Product，失败→Error，超时→UnknownWriteError。
   * 按限定 id 选目标 variant，mutate 后回读确认真实生效的值。
   */
  async setPrice(id: string, price: number): Promise<Product> {
    const q = parseQualifiedId(id);
    const ref = resolveRawWriteRef(await this.requireNode(q.productId), q); // 适配器内解析平台 ref
    if (!ref.variantId) throw new Error(`No variant found for product: ${id}`); // 找不到→明确失败，不猜
    await this.mutate(PRICE_MUTATION, priceVars(q.productId, fromGid(ref.variantId), price)); // 不进 withRetry
    return await this.requireGet(id); // 回读真实平台值作 after（按同一限定 id 读回该 variant）
  }

  /**
   * 改库存真实写。绝对设值（inventorySetQuantities，绝对语义）。
   * 按限定 id 选目标 variant + location；mutation 结构不变，只把 locationId 由限定 id 注入。
   *
   * `changeFromQuantity` + `idempotencyKey` 是 Shopify 2026-04 的强制要求（见 platform_api_reference.md）。
   * `currentAvailable` 缺失（查不到当前库存）→ 明确报错，不猜一个值当 changeFromQuantity。
   * idempotencyKey 每次调用现生成（randomUUID）——本次写与上次写是独立意图，不复用旧 key。
   */
  async setStock(id: string, stock: number): Promise<Product> {
    const q = parseQualifiedId(id);
    const ref = resolveRawWriteRef(await this.requireNode(q.productId), q);
    if (!ref.inventoryItemId) throw new Error(`No variant found for product: ${id}`);
    if (!ref.locationId) throw new Error(`No location found for product: ${id}`); // 多 location 须能定位到具体一个
    if (ref.currentAvailable === undefined)
      throw new Error(`Could not determine current stock for product: ${id}`); // changeFromQuantity 必须是真实值
    await this.mutate(
      STOCK_MUTATION,
      stockVars(fromGid(ref.inventoryItemId), fromGid(ref.locationId), stock, ref.currentAvailable, randomUUID()),
    );
    return await this.requireGet(id);
  }

  /** 相对调整：转成「实时查 + 绝对设值」，不为相对写单独做幂等补偿——绝对设值天然幂等于结果。 */
  async adjustStock(id: string, delta: number): Promise<Product> {
    const current = await this.requireGet(id); // 实时查真实平台当前值
    return this.setStock(id, current.stock + delta);
  }

  /** reset 对真实 dev store 无意义（不批量重置真实数据；dev store 整体重置走 Shopify 后台）。抛错。 */
  async reset(): Promise<void> {
    throw notSupported();
  }

  /**
   * 可逆性判定：改价 / 改库存恒可逆（再设回原值即可）；创建商品（create_product）恒不可逆
   * ——这是双重防线之一，rollback.ts 的拒绝分支是另一层，任一失守都还有另一层兜底。
   * 用可选链兜底缺失 toolCall（不误判为不可逆）。
   */
  isReversible(entry: OperationLogEntry): boolean {
    if (entry.toolCall?.name === 'create_product') return false;
    return true; // 本版默认可逆；真实不可逆操作（如已归档商品）留后续版本按语义核实
  }

  /**
   * 创建商品：前置确定性校验 → 确定性翻译 draft→ProductSetInput（LLM 不碰）
   * → productSet 一步建（synchronous:true）→ 回读真实平台值。mutate 不进 withRetry：
   * 超时/网络断 → UnknownWriteError，绝不自动重发（创建场景比改价更严——重发会建出重复品）。
   */
  async create(draft: ProductDraft): Promise<Product> {
    validateDraft(draft); // 前置校验先于网络：非法 draft 直接 failed，不发请求
    // 若 draft 要预设库存但没给 location，先确定性解析店铺默认 location（平台 GID 绝不让 LLM 杜撰）。
    // 不需要库存时不发这次读，零多余往返。
    const needsLocation = draft.variants.some(
      (v) => v.inventory?.some((inv) => inv.locationId === undefined),
    );
    const defaultLocationId = needsLocation ? await this.resolveDefaultLocationId() : undefined;
    const input = draftToProductSetInput(draft, defaultLocationId); // 确定性翻译（gid.ts 纯函数）
    const node = await this.mutateCreate(PRODUCT_SET_MUTATION, { input, synchronous: true });
    const gid = extractCreatedProductId(node);
    if (!gid) throw new UnknownWriteError('productSet returned no product id; effect unknown'); // 不猜 id
    const id = fromGid(gid); // 对外不暴露 GID
    const created = await this.get(id); // 回读真实平台值作 executed 的 Product（同 setPrice 回读）
    if (!created) throw new Error(`Product not found after create: ${id}`);
    return created;
  }

  /**
   * 解析店铺默认 location 的朴素 id —— 只读 query，经 withRetry（读幂等安全，同 queryProduct）。
   * 创建时 draft 要预设库存但没给 location 才调用（平台 location GID 由确定性代码解析，绝不让 LLM 杜撰）。
   * 择优 isPrimary→isActive→首个（extractDefaultLocationId）；一个都解析不到 → 抛明确错，绝不猜一个
   * location 硬发写。返回朴素 id（fromGid）供翻译层再 toGid，与既有 setStock location 路径同形。
   */
  private async resolveDefaultLocationId(): Promise<string> {
    const gid = await withRetry(async () => {
      let res;
      try {
        res = await gqlPost(
          this.url,
          { query: LOCATIONS_QUERY },
          { token: this.accessToken, timeoutMs: this.opts.timeoutMs, fetchFn: this.opts.fetchFn },
        );
      } catch (err) {
        throwRetryableNetwork(err); // 网络层 → 可重试退避（脱敏，不透底层错误）
      }
      // 复用既有读分类器（rootField='locations'）：5xx→retryable、顶层 auth/invalid/THROTTLED
      // 各自抛分类错误，畸形 body → null。与 queryProductOnce 同一错误纪律，无需另造分支。
      const { product: connection } = classifyShopifyRead(res!.status, res!.body, 'locations');
      return extractDefaultLocationId(connection); // 缺字段 / null → undefined（下面抛明确错）
    }, this.opts.retry);
    if (!gid) {
      // 店铺无任何可用 location（罕见 / 权限缺失）→ 明确失败，绝不猜一个 location 硬发创建。
      throw new Error('Could not resolve a store location for initial inventory; omit initial stock or check location access');
    }
    return fromGid(gid); // 朴素 id，翻译层再 toGid（对外不暴露 GID）
  }

  /**
   * 读 query（经 withRetry，读幂等安全）：返回原始 product 节点或 null（安全态）。
   * 网络层抛错 → throwRetryableNetwork（退避）；顶层鉴权 / 语法错 → 立即失败（不重试）。
   *
   * token 续期：顶层鉴权失败 + 注入了 renewToken + 本次读未续期过 → 调 renewToken 重取 token，
   * 用新 token 重试本次读（读幂等安全）。续期不可用 / 失败 → 透传原鉴权错（内核归 failed + 提示）。
   * 单次读只续期一次（renewedThisCall 防死循环）。
   */
  private async queryProduct(id: string): Promise<unknown | null> {
    let renewedThisCall = false; // 单次 queryProduct 调用只续期一次（防「续期后仍 401 → 再续期」死循环）
    return withRetry(async () => {
      try {
        return await this.queryProductOnce(id);
      } catch (err) {
        // 鉴权失败：试续期一次（读幂等，续期后重试安全）。续期不可用 / 失败 → 透传原错（归 failed）。
        if (isAuthError(err) && this.opts.renewToken && !renewedThisCall) {
          renewedThisCall = true;
          this.opts.onProgress?.({ kind: 'token_renew' }); // "Renewing Shopify access token…"
          try {
            this.accessToken = await this.opts.renewToken(); // 新 token 只进内存 + env，不日志化
          } catch {
            throw err; // 续期失败 → 透传原鉴权错（内核归 failed + 提示）
          }
          return await this.queryProductOnce(id); // 用新 token 重试本次读
        }
        throw err; // 非鉴权 / 无续期能力 / 已续期过 → 透传（归 failed / 重试）
      }
    }, this.opts.retry);
  }

  /** 单次读 query（不含续期，供 queryProduct 续期前后各调一次）。 */
  private async queryProductOnce(id: string): Promise<unknown | null> {
    let res;
    try {
      res = await gqlPost(
        this.url,
        {
          query: PRODUCT_QUERY,
          variables: {
            id: toGid(id, 'Product'),
            variantsFirst: this.variantsFirst,
            levelsFirst: this.levelsFirst,
          },
        }, // 确定性翻译，LLM 不碰
        { token: this.accessToken, timeoutMs: this.opts.timeoutMs, fetchFn: this.opts.fetchFn },
      );
    } catch (err) {
      throwRetryableNetwork(err); // 网络层 → 可重试退避（脱敏，不透出底层错误）
    }
    const parsed = classifyShopifyRead(res!.status, res!.body); // 双层错误 → {product} | 抛分类错误
    return parsed.product; // 空 / 缺字段 → null（安全态，不写不猜）
  }

  /** 查商品原始节点（写路径据此经 resolveRawWriteRef 解析平台 ref）。查不到抛错（写前商品须存在）。 */
  private async requireNode(id: string): Promise<unknown> {
    const product = await this.queryProduct(id);
    if (!product) throw new Error(`Product not found: ${id}`);
    return product;
  }

  /**
   * GraphQL mutation 发送：JSON POST → 双层错误 → 三态。
   * 关键：mutation【不】进 withRetry——超时 / 网络断抛 UnknownWriteError（可能已生效，绝不自动重发）。
   */
  private async mutate(doc: string, variables: Record<string, unknown>): Promise<void> {
    let res;
    try {
      res = await gqlPost(this.url, { query: doc, variables }, {
        token: this.accessToken,
        timeoutMs: this.opts.writeTimeoutMs ?? this.opts.timeoutMs, // 写超时可独立于读
        fetchFn: this.opts.fetchFn,
      });
    } catch {
      // 超时 / 网络断 = 写已发出但响应未达 → unknown。绝不重试。
      // 不透出底层错误对象（可能含 url / 凭证片段），只给脱敏文案。
      throw new UnknownWriteError('Write may or may not have taken effect (network/timeout)');
    }
    const outcome = classifyShopifyWrite(res.status, res.body); // 双层错误 → 三态
    if (outcome.status === 'executed') return; // 真实生效（userErrors 空 + 期望字段）
    if (outcome.status === 'unknown') throw new UnknownWriteError(outcome.reason); // 响应畸形等
    throw new Error(outcome.reason); // failed：userErrors / 顶层 errors / THROTTLED
  }

  /**
   * 创建专用 mutation 发送（结构复制 `mutate`）——区别只在 executed 时返回 mutation
   * payload 节点（供上层 `extractCreatedProductId` 取新建商品 id），而非既有 `mutate` 的 void。
   * 同样不进 withRetry：超时 / 网络断 → UnknownWriteError，绝不自动重发。
   */
  private async mutateCreate(doc: string, variables: Record<string, unknown>): Promise<unknown> {
    let res;
    try {
      res = await gqlPost(this.url, { query: doc, variables }, {
        token: this.accessToken,
        timeoutMs: this.opts.writeTimeoutMs ?? this.opts.timeoutMs,
        fetchFn: this.opts.fetchFn,
      });
    } catch {
      throw new UnknownWriteError('Write may or may not have taken effect (network/timeout)');
    }
    const outcome = classifyShopifyWrite(res.status, res.body); // 双层错误 → 三态（复用既有分类器）
    if (outcome.status === 'unknown') throw new UnknownWriteError(outcome.reason);
    if (outcome.status === 'failed') throw new Error(outcome.reason);
    // executed：classifyShopifyWrite 内部已成功 JSON.parse（否则会归 unknown），此处安全重解析取 payload。
    let json: any;
    try {
      json = JSON.parse(res.body);
    } catch {
      throw new UnknownWriteError('Malformed write response; effect unknown');
    }
    return json.data?.productSet;
  }

  /** 回读真实平台值（写 after / adjustStock 基线）。查不到抛错（写后商品消失属异常）。 */
  private async requireGet(id: string): Promise<Product> {
    const p = await this.get(id);
    if (!p) throw new Error(`Product not found after write: ${id}`);
    return p;
  }

  /** 排入一笔待对账：写命中 unknown 后由装配层调用，下次读同 id 时消化。只存领域值，不含平台符号。 */
  enqueueReconcile(p: PendingReconcile): void {
    this.pendingReconciles.set(p.id, p);
  }

  /**
   * 对账消化：若该 id 有待对账，用刚读到的 current 三值比对收敛，append 一条 reconciliation
   * 条目，出队。**绝不在此发起任何写**——收敛为 failed 只提示「可手动重发」，由用户重开轮次过确认门。
   */
  private async reconcileIfPending(id: string, current: Product | null): Promise<void> {
    const pending = this.pendingReconciles.get(id);
    if (!pending) return;
    const outcome = reconcile(current, pending.before, pending.attemptedAfter);
    this.pendingReconciles.delete(id); // 消化一次即出队（executed/failed 终态；unknown 也出队避免反复，提示用户）
    this.opts.onProgress?.({ kind: 'reconcile', outcome }); // "Reconciled previous write: executed/failed/unknown"
    await this.opts.appendReconcile?.({ reconciledOf: pending.unknownAt, status: outcome }); // append-only 留痕（脱敏）
  }
}

function notSupported(): Error {
  return new Error('Real Shopify store reset is not supported (use the Shopify admin to reset a dev store).');
}

/**
 * 前置确定性校验（与 `MockProductStore` 的同名函数逐字节等价——双实现同一纪律）：
 * title 非空、至少一个 variant、各 variant price 非负。失败先于任何网络调用（不发请求）。
 */
function validateDraft(draft: ProductDraft): void {
  if (!draft.title || draft.title.trim() === '') {
    throw new Error('ProductDraft.title must not be empty');
  }
  if (!draft.variants || draft.variants.length === 0) {
    throw new Error('ProductDraft.variants must contain at least one variant');
  }
  for (const v of draft.variants) {
    if (typeof v.price !== 'number' || v.price < 0) {
      throw new Error('ProductDraft variant price must be a non-negative number');
    }
  }
  // 多 variant 天然需要一个区分轴——这是电商领域通用约束（Shopify VariantOptionValueInput
  // 必填只是它在协议层的投影，不是平台特有校验），故在领域层前置校验，早于任何网络调用：
  // 明确拒绝 + 指出缺失哪个 option，绝不让「缺区分轴」的 draft 走到平台层才收到一句语义不清的
  // "syntax/field" 报错。
  if (draft.variants.length > 1) {
    const optionNames = draft.options ?? [];
    if (optionNames.length === 0) {
      throw new Error('ProductDraft.options must be provided when creating more than one variant');
    }
    for (const [i, v] of draft.variants.entries()) {
      const covered = new Set((v.optionValues ?? []).map((ov) => ov.optionName));
      for (const name of optionNames) {
        if (!covered.has(name)) {
          throw new Error(`ProductDraft variant[${i}] is missing optionValues for option "${name}"`);
        }
      }
    }
  }
}

/**
 * Shopify product 节点 → Product：缺字段安全降级，绝不杜撰、绝不抛。
 *
 * id 用内核传入的朴素 id（对外契约不暴露 GID）；variants 由 extractVariants 解析（平台无关领域语义）。
 * price / stock（向后兼容字段）取「目标 variant 在目标 location」的值——限定 id 时为指定
 * variant@location，裸 id 时为默认首个。这让 gate 读到的 current.price/stock 就是写目标粒度的值；
 * 目标定位不到时安全降级到首个 variant / 0（不杜撰、不抛）。
 */
function mapToProduct(id: string, product: unknown, q?: { variantId?: string; locationId?: string }): Product {
  const variants = extractVariants(product);
  const title = (product as any)?.title;
  const { variant, location } = resolveWriteRef(variants, { productId: id, ...q });
  return {
    id,
    title: typeof title === 'string' ? title : '',
    price: variant?.price ?? 0, // 目标 variant 价（限定 id→指定，裸 id→首个；缺失降级 0）
    stock: location?.available ?? 0, // 目标 location 库存（同上）
    variants: variants.length > 0 ? variants : undefined, // 向后兼容：无 variant 不带空数组
  };
}

/**
 * 列表页节点 → Product：节点自带 GID（products.nodes[].id），转朴素 id 后复用 mapToProduct。
 * 缺 id 安全降级为空串（不杜撰、不抛）；对外契约不暴露 GID。
 */
function mapNodeToProduct(node: unknown): Product {
  const gid = (node as any)?.id;
  const id = typeof gid === 'string' ? fromGid(gid) : '';
  return mapToProduct(id, node);
}
