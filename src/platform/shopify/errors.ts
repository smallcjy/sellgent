/**
 * Shopify GraphQL 双层错误 → 五分类 + 写三态（v0.2.1，§4.4）。
 *
 * Shopify 错误双层：顶层 errors[]（鉴权 / 语法 / THROTTLED 限流，HTTP 可能仍 200）+
 * mutation userErrors[]（业务拒绝）。分类硬编码、不配置化（避免误配「危险码当可重试」），
 * 复用 safeMessage 脱敏。错误分类按平台协议形态各自实现：每个平台的错误结构差异够大，
 * 跨平台强行共用一套分类器是负资产（路线 §3.5 / 需求 §6 定档）。
 */

import { safeMessage } from '../../llm/errors.js'; // 复用 v0.0.2 脱敏（只取 .message，不序列化 body）
import type { WriteOutcome } from '../writeOutcome.js'; // 中性位置（§4.1）

/** Shopify 错误五分类（按 GraphQL 协议形态独立定义）。 */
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

/** 把分类错误抛成 withRetry 能判可重试的错误（不改冻结的 withRetry）。 */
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
 * 判定一个抛出的错误是否为鉴权失败（v0.3.0 token 续期触发判据，§4.2）。
 * 只认 ShopifyError(kind:'auth')——续期重读只针对鉴权失败这一类（不对网络 / 限流 / 语法误触发）。
 */
export function isAuthError(err: unknown): boolean {
  return err instanceof ShopifyError && err.classified.kind === 'auth';
}

/**
 * 从顶层 errors[] 识别分类（鉴权 / THROTTLED / 语法）。关键字 / extensions.code 硬编码匹配（不配置化）。
 * 绝不回显 token / 完整 message（只给固定脱敏文案，NF-3.1）。
 *
 * v0.3.0 长尾错误码完整归类（§4.3，枚举值已用 api-doc-browser 于 2026-06-29 核对官方
 * 2026-04 GraphQL Admin 文档，见实现计划 §1.1）。硬编码不配置化避免误配「危险码当可重试」。
 * 真实枚举：THROTTLED / ACCESS_DENIED / INTERNAL_SERVER_ERROR / MAX_COST_EXCEEDED / SHOP_INACTIVE；
 * 文档无依据的 UNAUTHORIZED（实为 ACCESS_DENIED）/ UNPROCESSABLE / NOT_FOUND 不臆造枚举。
 * 未知 extensions.code → 保守归 unknown，透出【脱敏后】原始 code 供 trace（只是枚举字符串，无凭证）。
 */
export function classifyTopLevelErrors(errors: TopLevelError[]): ShopifyClassifiedError {
  const code = errors[0]?.extensions?.code ?? '';
  const msg = errors[0]?.message ?? '';
  switch (code) {
    case 'THROTTLED': // ≈429 限流（v0.2.1 既有）→ 读退避 / 写 failed（不变量 1）
      return { kind: 'rate_limited', message: 'Shopify rate limited (THROTTLED); retry later' };
    case 'ACCESS_DENIED': // ≈401 鉴权（v0.2.1 既有；§1.1：实为 ACCESS_DENIED 非 UNAUTHORIZED）→ auth
    case 'SHOP_INACTIVE': // 店铺停用（§1.1 本版补）→ auth（账户级，归 failed + 提示）
      return { kind: 'auth', message: 'Shopify auth failed; check access token / scopes or shop status' };
    case 'INTERNAL_SERVER_ERROR': // 平台内部错误（§1.1 本版补）→ retryable（读有界重试后 unknown，写 failed）
      return { kind: 'retryable', message: 'Shopify internal error; retry later' };
    case 'MAX_COST_EXCEEDED': // 单查询 cost 超 1000 点（§1.1 本版补；≠THROTTLED）→ invalid_request（重试无意义）
      return { kind: 'invalid_request', message: 'GraphQL query cost exceeded the limit; reduce query size' };
    default:
      break; // 落到下面的 message 正则 + 未知兜底
  }
  // 无明确 code：经 message 识别鉴权（token 无效 / scope 不足）——绝不回显 token（NF-3.1）。
  if (/access denied|unauthorized|not authorized|scope/i.test(msg))
    return { kind: 'auth', message: 'Shopify auth failed; check access token / scopes' };
  // 查询语法 / 字段错：参数类，立即失败不重试。
  if (/syntax|doesn't exist|isn't|invalid|GraphQL|no field|argument/i.test(msg))
    return { kind: 'invalid_request', message: 'Invalid GraphQL request (syntax/field)' };
  // 未知 extensions.code：保守归 unknown，透出脱敏后的原始 code 供 trace（NF-3.2 / NF-4.1）。
  return {
    kind: 'unknown',
    message: code
      ? `Unrecognized Shopify error code: ${sanitizeCode(code)}`
      : `Shopify error: ${safeMessage(new Error(msg)) || 'unrecognized'}`,
  };
}

/**
 * 脱敏未知 code（NF-4.1）：只保留字母 / 下划线（GraphQL extensions.code 的枚举形态），
 * 截断超长，绝不回显可能夹带的凭证片段。非法 / 空 → 'UNKNOWN'。
 */
function sanitizeCode(code: string): string {
  return String(code).replace(/[^A-Z_]/gi, '').slice(0, 64) || 'UNKNOWN';
}

/**
 * 兜底脱敏平台业务错误文本（NF-3.1，任务 9 复检发现的缺口）：mutation userErrors[].message
 * 是 Shopify 侧生成的自由文本，协议上不保证不含 token 形态子串（例如平台把请求上下文回显进
 * 错误提示）。之前只对固定分类文案脱敏（classifyTopLevelErrors 的 message 是硬编码常量，
 * 天然不带凭证），但 userErrors 分支直接回显平台原文——加一层模式脱敏兜底，绝不因为
 * "大概率不会发生" 就不做（不变量 4 / fail-closed，原则 1）。只识别 Shopify token 形态
 * （shpat_ / shpca_ / shpss_ 前缀）+ 通用长随机串，命中替换为占位符，不改变其余文本可读性。
 */
function redactTokenLike(message: string): string {
  return message
    .replace(/shp(?:at|ca|ss)_[A-Za-z0-9_-]{6,}/gi, '[redacted]') // Shopify token 前缀形态（前缀锚定；body 允许下划线，覆盖真实 token 与测试夹具两种形态）
    .replace(/\b[A-Za-z0-9]{32,}\b/g, '[redacted]'); // 兜底：无前缀但形态明显的长随机串（真实 token 是 32 位十六进制）
}

/**
 * 读路径：HTTP / 顶层 errors 分类 → { product } 或抛分类错误（供 withRetry 判退避）。
 * 网络层抛错由 get 的 withRetry 外层处理（这里只处理已拿到响应的情形）。
 * 畸形 body / 空 product → null（安全态，不写不猜，NF-2.4）。
 */
export function classifyShopifyRead(
  status: number,
  body: string,
  rootField = 'product', // 有界泛化（v0.3.2）：订单线传 'order'，复用同一 ShopifyError / 退避机制；默认 'product' 字节等价
): { product: unknown | null } {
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
  return { product: json.data?.[rootField] ?? null }; // 空节点 → null（安全态）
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
    return { status: 'failed', reason: `Shopify rejected the write: ${redactTokenLike(reason)}` }; // 业务拒绝（NF-2.3）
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
 * mutation payload 是否足以判定 executed（真实协议核对结论，非猜测）。
 *
 * 真实 Shopify 对「无操作写」（目标值 = 当前值）的成功响应，业务字段可以是 null——
 * 例如 `inventorySetQuantities` 真无变化时返回 `{ inventoryAdjustmentGroup: null, userErrors: [] }`
 * （已用真实 dev store 核对，见 platform_api_reference.md）。若仍要求业务字段非空才判 executed，
 * 会把这种真成功误判成 unknown。
 *
 * 因此判据放宽为：只要 payload 结构上带着 `userErrors` 这个键（哪怕是空数组），就说明
 * mutation 解析器已跑完且没有业务错误 → 足以判定 executed。只有当 payload 连 `userErrors`
 * 键都没有（真正结构异常 / 半截响应，理论上不应发生）时，才退回「至少一个非空业务字段」的
 * 兜底判断——不再乐观，仍归 unknown（不变量 3）。
 */
function hasExpectedField(payload: Record<string, any>): boolean {
  if (Array.isArray(payload.userErrors)) return true; // 空数组也算：解析器已跑完、无业务错误
  return Object.keys(payload).some((k) => k !== 'userErrors' && payload[k] != null); // 兜底：真正结构异常
}

/**
 * 分页中途彻底失败异常（v0.2.2，§4.5 / NF-3.4 / §6 定档）。
 *
 * 某页经有界重试 / 退避仍失败 → 抛此错（绝不静默把半量当全量，不变量 4）；
 * 经内核 executeRead 既有 catch 转为对用户的「未能拉全」反馈，内核循环不崩（验收 7）。
 * 只带「已拉到 N 个 / 第 M 页」脱敏信息——绝不带 cursor / 底层错误 / token（不变量 5 / NF-5.1）。
 */
export class PartialFetchError extends Error {
  constructor(
    public readonly fetched: number, // 已成功拉到的条目数
    public readonly page: number, // 失败发生在第几页
    noun = 'products', // 有界泛化（v0.3.2）：订单线传 'orders'；默认 'products' 字节等价
  ) {
    super(
      `Could not fetch all ${noun}: stopped at page ${page} having retrieved ${fetched} item(s). Please retry later.`,
    );
    this.name = 'PartialFetchError';
  }
}

/** list 响应薄解析结果（total 函数，永不抛——区分 throttled / 成功页，供 paginateAll 决策）。 */
export interface ListPageResult {
  throttled: boolean; // 顶层 THROTTLED（命中限流 → 退避重试本页）
  nodes: unknown[]; // products.nodes 原始节点（缺字段安全降级为空数组，由 adapter 映射）
  hasNextPage: boolean; // pageInfo.hasNextPage（缺失默认 false → 停止）
  endCursor: string | null; // pageInfo.endCursor（续拉游标）
}

/**
 * 读列表路径：HTTP / 顶层 errors 分类 + 取 products.nodes / pageInfo（v0.2.2，§4.5）。
 *
 * 与 v0.2.1 classifyShopifyRead 同源（复用 classifyTopLevelErrors 判 THROTTLED / 鉴权 / 语法），
 * 但针对列表结构、且为 total 函数：
 *   - 5xx / 网络层失败由 adapter 的有界重试 catch（这里只处理已拿到响应的情形）；
 *   - 顶层 THROTTLED → { throttled: true }（adapter 据此 backoffFor 退避重试本页，NF-3.2）；
 *   - 顶层 auth / 语法等不可重试错误 → 抛分类错误（让 adapter 走 PartialFetchError，立即失败不死循环）；
 *   - 成功页 → 取 nodes / pageInfo，缺字段安全降级（NF-2.4：nodes 缺 → []、hasNextPage 缺 → false）。
 */
export function classifyShopifyReadList(status: number, body: string, rootField = 'products'): ListPageResult {
  const empty: ListPageResult = { throttled: false, nodes: [], hasNextPage: false, endCursor: null };
  if (status >= 500) {
    // 5xx：可重试（与读单笔一致）。抛 retryable，由 adapter 有界重试 catch。
    throw new ShopifyError({ kind: 'retryable', message: `Shopify server error (${status})` });
  }
  let json: any;
  try {
    json = JSON.parse(body);
  } catch {
    // 畸形 / 截断 / 非 JSON（如登录重定向 HTML 页）→ 抛（adapter 转 PartialFetchError）。
    // 绝不再静默降级为空页：那会把「拉取失败」伪装成「空店」，误导用户（v0.3.x 修）。
    throw new ShopifyError({ kind: 'retryable', message: `Shopify returned a non-JSON response while listing ${rootField}` });
  }
  if (Array.isArray(json.errors) && json.errors.length > 0) {
    const cls = classifyTopLevelErrors(json.errors);
    if (cls.kind === 'rate_limited') return { ...empty, throttled: true }; // THROTTLED → 退避重试本页
    throw new ShopifyError(cls); // auth / invalid / unknown → 立即失败（不退避，adapter 转 PartialFetchError）
  }
  const conn = json.data?.[rootField];
  // data.<rootField> 为 null / 缺失（版本不符 / 结构异常 / 半截响应）→ 抛，绝不当空集。
  // 只有 nodes 确为数组（含 []）才是「成功页」——空数组 = 真·空集（NF-2.4）。
  if (!Array.isArray(conn?.nodes)) {
    throw new ShopifyError({
      kind: 'invalid_request',
      message: `Shopify list response missing ${rootField}.nodes; cannot distinguish an empty set from a failed fetch`,
    });
  }
  const nodes = conn.nodes; // 数组（可为空 = 真·空店）
  const pageInfo = conn?.pageInfo;
  return {
    throttled: false,
    nodes,
    hasNextPage: pageInfo?.hasNextPage === true, // 缺失 / 非 true → false（停止，不无限拉）
    endCursor: typeof pageInfo?.endCursor === 'string' ? pageInfo.endCursor : null,
  };
}
