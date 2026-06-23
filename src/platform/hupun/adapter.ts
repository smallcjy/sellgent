import type { Product } from '../../domain/product.js';
import type { ProductStore } from '../../domain/productStore.js';
import type { OperationLogEntry } from '../../logging/operationLog.js';
import { withRetry, type RetryConfig } from '../../llm/retry.js';
import { postForm, type FetchFn } from '../http/client.js';
import { buildSignedFields } from './sign.js';
import { deriveIdempotencyKey } from './idempotency.js';
import {
  classifyHttpStatus,
  classifyBusinessCode,
  classifyThrown,
  classifyWriteResult,
  UnknownWriteError,
  type ErpClassifiedError,
} from './errors.js';

/**
 * 万里牛适配器（v0.1.2 主角）—— 实现 ProductStore 同一契约：读 + 写均走真实 HTTP。
 *
 * 落地不变量 1 / 3 / 4 / 7：读路径接真实 ERP（签名 → POST → 退避 → 解析 → 映射）；
 * 写方法（setPrice/setStock/adjustStock）打真实 ERP——但写【不】进 withRetry：
 * 超时 / 网络断抛 UnknownWriteError（可能已生效，绝不自动重发，不变量 4 / NF-1.3）。
 * 写只发生在内核确认通过之后（不变量 1，由 loop.ts 调用时序保证，适配器不自检）。
 */

export interface HupunAdapterOptions {
  appKey: string;
  secret: string; // 只在 sign 内用，绝不日志化（不变量 4）
  baseURL: string; // 如 https://open-api.hupun.com/api
  timeoutMs: number;
  /** 写超时（v0.1.2，可独立于读；缺省回退读 timeoutMs）。写不重试，超时即 unknown，宜短。 */
  writeTimeoutMs?: number;
  retry: RetryConfig; // 复用 v0.0.2 RetryConfig
  /** 可注入 fetch（测试用 stub；默认走全局 fetch）。不影响凭证封闭性。 */
  fetchFn?: FetchFn;
}

const QUERY_PATH = '/erp/goods/spec/open/query/goodswithspeclist'; // 查询商品（spec §6 待冒烟核实）
const PRICE_PATH = '/erp/goods/update/item'; // 改价（spec §10-4 初值，冒烟核实 path / 字段 / 单位）
const STOCK_PATH = '/erp/open/inventory/syn'; // 改库存（spec §10-5 初值，冒烟核实全量 / 增量语义）

export class HupunAdapter implements ProductStore {
  constructor(private readonly opts: HupunAdapterOptions) {}

  /** 读路径唯一变化点：契约签名与 Mock 完全一致（不变量 7）。查不到返回 null（安全态，NF-2.5）。 */
  async get(id: string): Promise<Product | null> {
    const biz = { item_code: id, page: '1', limit: '1' }; // 业务参数（单页可达，不拉全量，spec §2.3）
    const result = await this.request(QUERY_PATH, biz); // 成功 → 业务 data；失败 → 抛分类错误
    const first = result?.data?.[0];
    if (!first) return null; // 空集 = 查不到 = 安全态（不写不猜）
    return mapToProduct(first); // ERP 字段 → Product（缺字段安全降级，§4.5）
  }

  /**
   * 改价真实写（不变量 1：被调用即已过确认门）。成功返回 Product（→executed），
   * 业务拒绝 / 鉴权 / 参数 / 限流抛普通 Error（→failed），超时 / 网络断抛 UnknownWriteError（→unknown）。
   */
  async setPrice(id: string, price: number): Promise<Product> {
    const idemKey = deriveIdempotencyKey(id, 'price', price); // 幂等键（§4.1 / NF-1.3）
    const biz = { item_code: id, price: String(price) }; // LLM 不碰，确定性翻译（字段 / 单位待冒烟核实）
    await this.write(PRICE_PATH, biz, idemKey); // 写不进 withRetry（不变量 4）
    return await this.requireGet(id); // 回读真实平台值作 after（NF-1.6）
  }

  /**
   * 改库存真实写。语义=绝对设值（沿用 v0.0.1 setStock）；万里牛若只支持增量则适配器内
   * 转「查 + 算差 + 增量同步」（spec §10-5），仍对内核呈现绝对设值。
   */
  async setStock(id: string, stock: number): Promise<Product> {
    const idemKey = deriveIdempotencyKey(id, 'stock', stock);
    const biz = { item_code: id, qty: String(stock), sync_type: 'cover' }; // 全量覆盖语义待冒烟核实
    await this.write(STOCK_PATH, biz, idemKey);
    return await this.requireGet(id);
  }

  /**
   * 相对调整：本版转「实时查 + 绝对设值」实现（spec §2.5），不为相对写单独做幂等补偿——
   * 绝对设值天然幂等于「结果」。先查真实平台当前值，再以绝对设值落地。
   */
  async adjustStock(id: string, delta: number): Promise<Product> {
    const current = await this.requireGet(id); // 实时查真实平台当前值
    return this.setStock(id, current.stock + delta); // 转绝对设值
  }

  /** reset 对真实 ERP 无意义（不重置真实数据）；抛错，避免误清真实库（沿用 v0.1.1）。 */
  async reset(): Promise<void> {
    throw notSupported();
  }

  /**
   * 可逆性判定（委托适配器，§4.5 / NF-1.5）：本版改价 / 改库存恒可逆；
   * 为真实不可逆操作（已发货 / 已锁定）预留拒绝路径——具体须冒烟期按真实 ERP 语义核实（spec §10-2）。
   */
  isReversible(_entry: OperationLogEntry): boolean {
    return true; // 本版默认可逆；机制就位，真实不可逆判定留冒烟核实
  }

  /**
   * 真实写发送（NF-1.3 / NF-2.1 / 不变量 4）：签名 → POST → 三态判定。
   * 关键：写【不】进 withRetry——超时 / 网络断抛 UnknownWriteError（可能已生效，绝不自动重发）。
   * 幂等键随业务参数一同签名 / 提交（§2.2）；Secret 只在 sign 内用、绝不外泄（不变量 4 / NF-1.7）。
   */
  private async write(
    path: string,
    biz: Record<string, string>,
    idemKey: string,
  ): Promise<void> {
    const sys = {
      _app: this.opts.appKey,
      _t: String(Math.floor(Date.now() / 1000)),
      _s: '',
    };
    // 幂等键 _idem 并入业务参数一同签名 / 提交（NF-1.7：签名串含 Secret 不可观测）。
    const fields = buildSignedFields(
      { ...biz, _idem: idemKey },
      sys,
      this.opts.secret,
    );
    let res;
    try {
      res = await postForm(this.opts.baseURL + path, fields, {
        timeoutMs: this.opts.writeTimeoutMs ?? this.opts.timeoutMs, // 写超时（可独立于读，§4.6）
        fetchFn: this.opts.fetchFn,
      });
    } catch {
      // 超时 / 网络断 = 写已发出但响应未达 → unknown（不变量 3 / NF-1.4）。绝不重试（不变量 4）。
      // 注意：不把底层错误对象透出（可能含 url / 凭证片段），只给脱敏文案（不变量 4 / NF-1.7）。
      throw new UnknownWriteError(
        'Write may or may not have taken effect (network/timeout)',
      );
    }
    const outcome = classifyWriteResult(res.status, res.body); // 三态分类（§4.2）
    if (outcome.status === 'executed') return; // 真实生效
    if (outcome.status === 'unknown') throw new UnknownWriteError(outcome.reason); // 200 畸形等
    throw new Error(outcome.reason); // failed：业务拒绝 / 限流 / 鉴权 / 参数（NF-2.2/2.3）
  }

  /** 回读真实平台值（写 after / adjustStock 基线，NF-1.6）。查不到抛错（写后商品消失属异常）。 */
  private async requireGet(id: string): Promise<Product> {
    const p = await this.get(id);
    if (!p) throw new Error(`Product not found after write: ${id}`);
    return p;
  }

  /**
   * 一次签名请求 + 有界退避（复用 v0.0.2 withRetry）。退避只认「可重试 / 限流」（§4.3 / §10-2）。
   * 鉴权 / 参数类立即失败不重试；凭证绝不进抛出的错误（不变量 4）。
   * 仅用于【读】路径——写路径不进 withRetry（不变量 4 / NF-1.3）。
   */
  private async request(
    path: string,
    biz: Record<string, string>,
  ): Promise<any> {
    return withRetry(async () => {
      const sys = {
        _app: this.opts.appKey,
        _t: String(Math.floor(Date.now() / 1000)),
        _s: '',
      };
      const fields = buildSignedFields(biz, sys, this.opts.secret); // 签名在适配器内算
      let res;
      try {
        res = await postForm(this.opts.baseURL + path, fields, {
          timeoutMs: this.opts.timeoutMs,
          fetchFn: this.opts.fetchFn,
        });
      } catch (err) {
        throwClassified(classifyThrown(err)); // 网络层 → 可重试，withRetry 退避
      }
      if (res!.status !== 200) {
        // 网关 HTTP 异常状态
        throwClassified(classifyHttpStatus(res!.status)); // retryable/rate_limited → 退避；其余立即失败
      }
      const parsed = JSON.parse(res!.body); // 统一信封 {code, data}
      if (parsed.code !== 0) throwClassified(classifyBusinessCode(parsed.code)); // code!=0 业务拒绝
      return parsed.data; // {data:[...], has_more, page_no}
    }, this.opts.retry);
  }
}

function notSupported(): Error {
  return new Error(
    'Real ERP write is not supported in v0.1.1; writes land in v0.1.2.',
  );
}

/** 把 ErpClassifiedError 抛成 withRetry 能判可重试的错误（定档 §10-2，为不改 v0.1.0 冻结的 withRetry）。 */
function throwClassified(cls: ErpClassifiedError): never {
  const e = new Error(cls.message) as Error & {
    status?: number;
    headers?: Record<string, string>;
  };
  // 让 classifyLlmError 把可重试 / 限流类归 retryable（status>=500 → retryable, errors.ts:45）。
  if (cls.kind === 'retryable' || cls.kind === 'rate_limited') e.status = 503;
  // Retry-After 透传：classifyLlmError 经 parseRetryAfter 从 headers['retry-after'] 读取，
  // getRetryDelay 优先采用（retry.ts:36）。放 headers 而非裸属性，才被既有判据识别。
  if (cls.retryAfterSec != null) {
    e.headers = { 'retry-after': String(cls.retryAfterSec) };
  }
  throw e;
}

/**
 * ERP 商品对象 → Product。字段名以冒烟期实测为准（spec §6 待核实），此处为初值映射。
 * 缺字段 / 类型不符 → 安全降级（数值缺失填 0、标题缺失填空串），绝不杜撰、绝不抛（不变量 3）。
 */
function mapToProduct(raw: any): Product {
  return {
    id: String(raw.item_code ?? raw.spec_code ?? raw.goods_id ?? ''),
    title: String(raw.goods_name ?? raw.spec_name ?? ''),
    price: toNumber(raw.sale_price ?? raw.price), // 实际价格字段冒烟核实（可能为分→元换算）
    stock: toNumber(raw.stock ?? raw.quantity),
  };
}

function toNumber(v: unknown): number {
  const n = typeof v === 'string' ? Number(v) : (v as number);
  return Number.isFinite(n) ? n : 0; // 非法 / 缺失 → 0（安全降级，不抛）
}
