import type { Product } from '../../domain/product.js';
import type { ProductStore } from '../../domain/productStore.js';
import type { OperationLogEntry } from '../../logging/operationLog.js';
import { withRetry, type RetryConfig } from '../../llm/retry.js';
import { UnknownWriteError } from '../writeOutcome.js'; // 中性位置（§4.1）
import { gqlPost, type FetchFn } from './graphqlClient.js';
import {
  toGid,
  fromGid,
  extractVariantRef,
  priceVars,
  stockVars,
  PRODUCT_QUERY,
  PRICE_MUTATION,
  STOCK_MUTATION,
  type VariantRef,
} from './gid.js';
import { classifyShopifyRead, classifyShopifyWrite, throwRetryableNetwork } from './errors.js';

/**
 * Shopify 适配器（v0.2.1 主角）—— 实现 ProductStore 同一契约：读 + 写均走真实 GraphQL HTTP。
 *
 * 落地不变量 1 / 3 / 4 / 5 / 7：读路径走 query（经 withRetry，读幂等安全）；写方法
 * （setPrice/setStock/adjustStock）走 mutation——但写【不】进 withRetry：超时 / 网络断抛
 * UnknownWriteError（可能已生效，绝不自动重发，不变量 4 / NF-1.3）。写只发生在内核确认通过之后
 * （不变量 1，由 loop.ts 调用时序保证，适配器不自检）。GraphQL 文档 / variables 由确定性代码
 * 翻译（gid.ts），LLM 不碰（大脑不做手，需求 §2.1）。
 */

export interface ShopifyAdapterOptions {
  shop: string; // <shop>.myshopify.com
  accessToken: string; // 只在 gqlPost 组头时用，绝不日志化（不变量 4 / NF-3.1）
  apiVersion: string; // 如 '2026-04'
  timeoutMs: number; // 读超时
  writeTimeoutMs?: number; // 写超时（可独立于读；缺省回退读超时）
  retry: RetryConfig; // 复用 v0.0.2 RetryConfig，只用于读（写不进退避）
  fetchFn?: FetchFn; // 测试注入 stub
}

export class ShopifyAdapter implements ProductStore {
  constructor(private readonly opts: ShopifyAdapterOptions) {}

  private get url(): string {
    return `https://${this.opts.shop}/admin/api/${this.opts.apiVersion}/graphql.json`;
  }

  /** 读：契约签名与 Mock / hupun 完全一致（不变量 7）。查不到返回 null（安全态，NF-2.4）。经 withRetry（读幂等安全）。 */
  async get(id: string): Promise<Product | null> {
    const product = await this.queryProduct(id);
    if (!product) return null;
    return mapToProduct(id, product);
  }

  /** 改价真实写（不变量 1：被调用即已过确认门）。绝对设值。成功→Product，失败→Error，超时→UnknownWriteError。 */
  async setPrice(id: string, price: number): Promise<Product> {
    const ref = await this.requireRef(id); // 读取真实 variantId（确定性翻译需要，LLM 不碰）
    if (!ref.variantId) throw new Error(`No variant found for product: ${id}`);
    await this.mutate(PRICE_MUTATION, priceVars(id, fromGid(ref.variantId), price)); // 不进 withRetry（不变量 4）
    return await this.requireGet(id); // 回读真实平台值作 after（不变量 5 / NF-4.1）
  }

  /** 改库存真实写。绝对设值（inventorySetQuantities，绝对语义）。默认单 location（多 location 留 v0.3.0，§10-4）。 */
  async setStock(id: string, stock: number): Promise<Product> {
    const ref = await this.requireRef(id); // 读取真实 inventoryItemId + 默认 location
    if (!ref.inventoryItemId || !ref.locationId)
      throw new Error(`No inventory item / location found for product: ${id}`);
    await this.mutate(
      STOCK_MUTATION,
      stockVars(fromGid(ref.inventoryItemId), fromGid(ref.locationId), stock),
    );
    return await this.requireGet(id);
  }

  /** 相对调整：转「实时查 + 绝对设值」（沿用 v0.1.2 §2.5），不为相对写单独做幂等补偿——绝对设值天然幂等于结果。 */
  async adjustStock(id: string, delta: number): Promise<Product> {
    const current = await this.requireGet(id); // 实时查真实平台当前值
    return this.setStock(id, current.stock + delta);
  }

  /** reset 对真实 dev store 无意义（不批量重置真实数据；dev store 整体重置走 Shopify 后台）。抛错。 */
  async reset(): Promise<void> {
    throw notSupported();
  }

  /** 可逆性判定（委托适配器，§4.8 / NF-1.5）：本版改价 / 改库存恒可逆（再设回原值即可）。 */
  isReversible(_entry: OperationLogEntry): boolean {
    return true; // 本版默认可逆；真实不可逆操作（如已归档商品）留 v0.3.0 按语义核实
  }

  /**
   * 读 query（经 withRetry，读幂等安全）：返回原始 product 节点或 null（安全态）。
   * 网络层抛错 → throwRetryableNetwork（退避）；顶层鉴权 / 语法错 → 立即失败（不重试）。
   */
  private async queryProduct(id: string): Promise<unknown | null> {
    return withRetry(async () => {
      let res;
      try {
        res = await gqlPost(
          this.url,
          { query: PRODUCT_QUERY, variables: { id: toGid(id, 'Product') } }, // 确定性翻译，LLM 不碰
          { token: this.opts.accessToken, timeoutMs: this.opts.timeoutMs, fetchFn: this.opts.fetchFn },
        );
      } catch (err) {
        throwRetryableNetwork(err); // 网络层 → 可重试退避（脱敏，不透出底层错误）
      }
      const parsed = classifyShopifyRead(res!.status, res!.body); // 双层错误 → {product} | 抛分类错误
      return parsed.product; // 空 / 缺字段 → null（安全态，不写不猜）
    }, this.opts.retry);
  }

  /** 查商品并解析写路径所需引用（variantId / inventoryItemId / locationId）。查不到抛错（写前商品须存在）。 */
  private async requireRef(id: string): Promise<VariantRef> {
    const product = await this.queryProduct(id);
    if (!product) throw new Error(`Product not found: ${id}`);
    return extractVariantRef(product);
  }

  /**
   * GraphQL mutation 发送（不变量 3 / 4 / NF-1.3）：JSON POST → 双层错误 → 三态。
   * 关键：mutation【不】进 withRetry——超时 / 网络断抛 UnknownWriteError（可能已生效，绝不自动重发）。
   */
  private async mutate(doc: string, variables: Record<string, unknown>): Promise<void> {
    let res;
    try {
      res = await gqlPost(this.url, { query: doc, variables }, {
        token: this.opts.accessToken,
        timeoutMs: this.opts.writeTimeoutMs ?? this.opts.timeoutMs, // 写超时可独立于读（§4.6）
        fetchFn: this.opts.fetchFn,
      });
    } catch {
      // 超时 / 网络断 = 写已发出但响应未达 → unknown（不变量 3 / NF-1.4）。绝不重试（不变量 4）。
      // 不透出底层错误对象（可能含 url / 凭证片段），只给脱敏文案（不变量 4 / NF-3.1）。
      throw new UnknownWriteError('Write may or may not have taken effect (network/timeout)');
    }
    const outcome = classifyShopifyWrite(res.status, res.body); // 双层错误 → 三态（§4.4）
    if (outcome.status === 'executed') return; // 真实生效（userErrors 空 + 期望字段）
    if (outcome.status === 'unknown') throw new UnknownWriteError(outcome.reason); // 响应畸形等
    throw new Error(outcome.reason); // failed：userErrors / 顶层 errors / THROTTLED
  }

  /** 回读真实平台值（写 after / adjustStock 基线，不变量 5）。查不到抛错（写后商品消失属异常）。 */
  private async requireGet(id: string): Promise<Product> {
    const p = await this.get(id);
    if (!p) throw new Error(`Product not found after write: ${id}`);
    return p;
  }
}

function notSupported(): Error {
  return new Error('Real Shopify store reset is not supported (use the Shopify admin to reset a dev store).');
}

/**
 * Shopify product 节点 → Product（缺字段安全降级，绝不杜撰、绝不抛，NF-2.4）。
 * id 用内核传入的朴素 id（对外契约不暴露 GID）；price / stock 取第一个 variant 的当前值。
 */
function mapToProduct(id: string, product: unknown): Product {
  const ref = extractVariantRef(product);
  const title = (product as any)?.title;
  return {
    id,
    title: typeof title === 'string' ? title : '',
    price: ref.price ?? 0, // 缺失安全降级（不杜撰）
    stock: ref.available ?? 0,
  };
}
