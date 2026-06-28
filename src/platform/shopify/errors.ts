/**
 * Shopify GraphQL 双层错误 → 五分类 + 写三态（v0.2.1，§4.4）—— 不复用 classifyHupunError。
 *
 * Shopify 错误双层：顶层 errors[]（鉴权 / 语法 / THROTTLED 限流，HTTP 可能仍 200）+
 * mutation userErrors[]（业务拒绝）。结构对齐 v0.0.2 ClassifiedError / v0.1.2 WriteOutcome 范式
 * （硬编码、不配置化，避免误配「危险码当可重试」；复用 safeMessage 脱敏），语义按 GraphQL 重写。
 * 与万里牛单层 HTTP status + 业务 code 形态不同，强行复用是负资产（路线 §3.5 / 需求 §6 定档）。
 */

import { safeMessage } from '../../llm/errors.js'; // 复用 v0.0.2 脱敏（只取 .message，不序列化 body）
import type { WriteOutcome } from '../writeOutcome.js'; // 中性位置（§4.1）

/** Shopify 错误五分类（语义独立，对齐 ErpErrorKind 范式）。 */
export type ShopifyErrorKind =
  | 'retryable' // 网络 / 5xx / 连接断 —— 读走退避
  | 'rate_limited' // THROTTLED（cost 限流）—— 读退避；写归 failed（§2.4 定档）
  | 'auth' // token 无效 / scope 不足 —— 立即失败
  | 'invalid_request' // 查询语法错 / variant 不存在 / 参数类 —— 立即失败
  | 'unknown'; // 无法识别 —— 立即失败给脱敏 message

export interface ShopifyClassifiedError {
  kind: ShopifyErrorKind;
  /** 已脱敏：只取简短描述，绝不含 token / 请求头 / 完整 body（NF-3.1）。面向用户，英文。 */
  message: string;
}

interface TopLevelError {
  message?: string;
  extensions?: { code?: string };
}

/** 把分类错误抛成 withRetry 能判可重试的错误（沿用 hupun throwClassified 范式，不改冻结的 withRetry）。 */
class ShopifyError extends Error {
  status?: number;
  constructor(public readonly classified: ShopifyClassifiedError) {
    super(classified.message);
    this.name = 'ShopifyError';
    // 让 classifyLlmError 把可重试 / 限流类归 retryable（status>=500 → retryable）。
    if (classified.kind === 'retryable' || classified.kind === 'rate_limited') {
      this.status = 503;
    }
  }
}

/**
 * 读路径网络层异常（fetch 抛 TypeError / DNS 失败）→ 抛可重试 ShopifyError（供 withRetry 退避）。
 * 只取脱敏 message，绝不透出底层错误对象（可能含 url / token 片段，NF-3.1）。
 * 超时（AbortError）由 withRetry 的 isAbortError 单独处理，不到这里。
 */
export function throwRetryableNetwork(err: unknown): never {
  throw new ShopifyError({ kind: 'retryable', message: safeMessage(err) || 'Shopify network error' });
}

/**
 * 从顶层 errors[] 识别分类（鉴权 / THROTTLED / 语法）。关键字 / extensions.code 硬编码匹配（不配置化）。
 * 绝不回显 token / 完整 message（只给固定脱敏文案，NF-3.1）。
 */
export function classifyTopLevelErrors(errors: TopLevelError[]): ShopifyClassifiedError {
  const code = errors[0]?.extensions?.code ?? '';
  const msg = errors[0]?.message ?? '';
  if (code === 'THROTTLED')
    return { kind: 'rate_limited', message: 'Shopify rate limited (THROTTLED); retry later' };
  // 鉴权：经 message / code 识别（token 无效 / scope 不足）——绝不回显 token（NF-3.1）。
  if (code === 'ACCESS_DENIED' || /access denied|unauthorized|not authorized|scope/i.test(msg))
    return { kind: 'auth', message: 'Shopify auth failed; check access token / scopes' };
  // 查询语法 / 字段错：参数类，立即失败不重试。
  if (/syntax|doesn't exist|isn't|invalid|GraphQL|no field|argument/i.test(msg))
    return { kind: 'invalid_request', message: 'Invalid GraphQL request (syntax/field)' };
  return { kind: 'unknown', message: `Shopify error: ${safeMessage(new Error(msg)) || 'unrecognized'}` };
}

/**
 * 读路径：HTTP / 顶层 errors 分类 → { product } 或抛分类错误（供 withRetry 判退避）。
 * 网络层抛错由 get 的 withRetry 外层处理（这里只处理已拿到响应的情形）。
 * 畸形 body / 空 product → null（安全态，不写不猜，NF-2.4）。
 */
export function classifyShopifyRead(status: number, body: string): { product: unknown | null } {
  if (status >= 500) throw new ShopifyError({ kind: 'retryable', message: `Shopify server error (${status})` });
  let json: any;
  try {
    json = JSON.parse(body);
  } catch {
    return { product: null }; // 畸形 → 安全态 null（NF-2.4）
  }
  if (Array.isArray(json.errors) && json.errors.length > 0) {
    throw new ShopifyError(classifyTopLevelErrors(json.errors)); // retryable/rate_limited→退避；auth/invalid→立即失败
  }
  return { product: json.data?.product ?? null }; // 空 product → null（安全态）
}

/**
 * 写路径：双层错误 → 三态（NF-1.4 / §2.4）。
 *
 * 顶层 errors（THROTTLED / 鉴权 / 5xx）→ failed（写不重试，区别于读，NF-2.2）；
 * mutation userErrors 非空 → failed（业务拒绝）；mutation 返回期望字段且 userErrors 空 → executed；
 * 其余（响应畸形 / 无法判定）→ unknown（保守暴露，不变量 3）。
 * 超时 / 网络断不走这里（在适配器 mutate catch 抛 UnknownWriteError）。
 */
export function classifyShopifyWrite(status: number, body: string): WriteOutcome {
  if (status >= 500)
    return { status: 'failed', reason: `Shopify server error (${status}); not retried for writes` };
  let json: any;
  try {
    json = JSON.parse(body);
  } catch {
    return { status: 'unknown', reason: 'Malformed write response; effect unknown' }; // 不变量 3
  }
  // 顶层 errors（含 THROTTLED）：写命中一律 failed（写重试有副作用风险，§2.4 定档）。
  if (Array.isArray(json.errors) && json.errors.length > 0) {
    const cls = classifyTopLevelErrors(json.errors);
    return { status: 'failed', reason: cls.message }; // 脱敏 reason，绝不带完整 body / token（不变量 4）
  }
  // mutation payload：取第一个 mutation 字段的 userErrors + 期望字段（结构由 gid.ts 文档保证）。
  const payload = firstMutationPayload(json.data);
  if (!payload) return { status: 'unknown', reason: 'Unrecognized mutation response; effect unknown' };
  if (Array.isArray(payload.userErrors) && payload.userErrors.length > 0) {
    const reason = safeMessage(new Error(payload.userErrors[0]?.message ?? 'business rejection'));
    return { status: 'failed', reason: `Shopify rejected the write: ${reason}` }; // 业务拒绝（NF-2.3）
  }
  if (hasExpectedField(payload)) return { status: 'executed' }; // userErrors 空 + 期望字段 → 真实生效
  return { status: 'unknown', reason: 'Mutation returned no errors but no expected field; effect unknown' };
}

/** 取 data 下第一个 mutation 字段的 payload（{ userErrors, <期望字段> }）。无 data / 空对象 → null。 */
function firstMutationPayload(data: unknown): Record<string, any> | null {
  if (data == null || typeof data !== 'object') return null;
  const keys = Object.keys(data as object);
  if (keys.length === 0) return null;
  const payload = (data as any)[keys[0]];
  if (payload == null || typeof payload !== 'object') return null;
  return payload;
}

/**
 * mutation payload 是否含「期望字段」——除 userErrors 外存在至少一个非空业务字段
 * （productVariants / inventoryAdjustmentGroup 等），证明 mutation 真实落地。
 * 仅 userErrors（且为空）而无业务字段 → 无法确认生效 → 交 unknown 判定。
 */
function hasExpectedField(payload: Record<string, any>): boolean {
  return Object.keys(payload).some((k) => k !== 'userErrors' && payload[k] != null);
}
