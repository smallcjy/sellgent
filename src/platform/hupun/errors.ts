import { safeMessage } from '../../llm/errors.js'; // 复用 v0.0.2 脱敏：只取 .message，不序列化 body

/**
 * ERP 错误分类（spec §6 定档 (b) / 验收 4）—— 对齐 v0.0.2 ClassifiedError 范式，语义独立。
 *
 * 结构对齐 v0.0.2 ClassifiedError（kind + 脱敏 message + 可选 retryAfterSec），但用独立
 * ErpErrorKind 枚举避免 ERP 码污染 LlmErrorKind。状态码硬编码、不配置化（仿 classifyLlmError，
 * 配置化会被误配成「危险码当可重试」）。
 */

/** ERP 错误五分类（语义独立于 LlmErrorKind，spec §6 定档 (b)）。 */
export type ErpErrorKind =
  | 'retryable' // 901 超时 / 902 网络 / 5xx / 连接断 —— 走退避
  | 'rate_limited' // 801 接口受限 —— 命中限流，按可重试退避（Retry-After 优先）
  | 'auth' // 408 无效应用 / 503 未关联系统 —— 立即失败，提示检查凭证与系统时间
  | 'invalid_request' // 405/406/409/807/1005/1006 —— 参数类，立即失败
  | 'unknown'; // 600 / 1400+ 业务异常 / code!=0 / 无法识别 —— 立即失败，给脱敏 message

export interface ErpClassifiedError {
  kind: ErpErrorKind;
  /** 已脱敏：只取简短描述，绝不含凭证 / 签名串 / body（NF-1.4 / NF-3.1）。面向用户，英文。 */
  message: string;
  /** 若 ERP 返回 Retry-After（秒），限流 / 可重试退避优先采用。 */
  retryAfterSec?: number;
}

/**
 * HTTP 状态 + 业务 code → 五分类（路线 §6.5 建议表为初值，冒烟期核实，NF-5.2）。
 * 状态码硬编码归类（仿 classifyLlmError），凭证绝不进任何返回的 message（不变量 4）。
 *
 * 归类顺序：先匹配具体 ERP 码（801/901/902/408/503/参数类/1400+），再落通用 HTTP 5xx。
 * 通用 5xx 限定 500–599 真实网关错误——否则 807/1005/1006/1400+ 这类 ≥500 的 ERP 码会被误吞为 retryable。
 */
export function classifyHttpStatus(
  status: number,
  retryAfterSec?: number,
): ErpClassifiedError {
  if (status === 801)
    return {
      kind: 'rate_limited',
      message: 'ERP rate limited (801); retry later',
      retryAfterSec,
    };
  if (status === 901)
    return { kind: 'retryable', message: 'ERP request timeout (901)' };
  if (status === 902)
    return { kind: 'retryable', message: 'ERP network error (902)' };
  if (status === 408)
    return {
      kind: 'auth',
      message: 'Invalid app (408); check AppKey / Secret / system clock',
    };
  if (status === 503)
    return {
      kind: 'auth',
      message: 'System not linked (503); check ERP authorization',
    };
  if (
    status === 406 ||
    status === 405 ||
    status === 409 ||
    status === 807 ||
    status === 1005 ||
    status === 1006
  )
    return { kind: 'invalid_request', message: `Invalid request (${status})` };
  if (status >= 1400)
    return { kind: 'unknown', message: `ERP business error (${status})` }; // 1400+ 只归类、不还原内部码（spec §6 定档）
  if (status >= 500 && status < 600)
    return { kind: 'retryable', message: `ERP server error (${status})` }; // 真实 HTTP 5xx 网关错误
  return { kind: 'unknown', message: `Unrecognized ERP status (${status})` };
}

/** 业务层：HTTP 200 但 body.code != 0 → 业务拒绝，归 unknown，message 取脱敏文本（不含完整 body）。 */
export function classifyBusinessCode(code: number): ErpClassifiedError {
  return { kind: 'unknown', message: `ERP business rejection (code ${code})` };
}

/** 兜底：网络层异常（fetch 抛错）→ 可重试；其余 → 取脱敏 message。 */
export function classifyThrown(err: unknown): ErpClassifiedError {
  // fetch 在网络断 / DNS 失败时抛 TypeError；超时抛 AbortError
  // （由 withRetry 的 isAbortError 单独处理，不到这里）。
  return { kind: 'retryable', message: safeMessage(err) || 'ERP network error' };
}

// ── v0.1.2 写路径：三态分类 + 未知态专用异常（实现计划 §4.2）────────────────

/**
 * 写未知态专用异常（超时 / 网络断）。
 *
 * performWrite / applyRollback 据 `instanceof UnknownWriteError` 把结果记为 unknown
 * （不变量 3）——超时 / 网络断意味着「写已发出但响应未达」，可能已生效，绝不能当成功
 * （before/after 会错）、也绝不能当失败（用户会重下指令造成重复改）。
 */
export class UnknownWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnknownWriteError';
  }
}

/**
 * 写落地三态（spec §2.6 定档）。failed / unknown 带脱敏 reason。
 * - executed：真实生效。
 * - failed：明确未生效（业务拒绝 / 鉴权 / 参数 / 限流）——写不盲目重试。
 * - unknown：无法确认是否生效（200 但响应畸形等）——保守暴露不确定性。
 */
export type WriteOutcome =
  | { status: 'executed' }
  | { status: 'failed'; reason: string }
  | { status: 'unknown'; reason: string };

/**
 * 真实写响应 → 三态（NF-1.4 / §2.6）。
 *
 * HTTP 200 且 code=0 → executed；业务拒绝（code!=0）→ failed（明确未生效）；
 * 非 200（限流 / 鉴权 / 参数）→ failed（写不重试，区别于读，NF-2.2）；
 * 200 但响应畸形（解析不出 code）→ unknown（无法确认是否生效，保守暴露，不变量 3）。
 *
 * 超时 / 网络断不走这里——在适配器 write() 内 catch 后直接抛 UnknownWriteError，
 * 因为「写已发出但响应未达」是 unknown 的核心场景，需与「收到明确拒绝响应」（failed）严格区分。
 */
export function classifyWriteResult(status: number, body: string): WriteOutcome {
  if (status === 200) {
    let parsed: { code?: number };
    try {
      parsed = JSON.parse(body);
    } catch {
      // 200 但响应畸形：无法确认是否生效 → 保守 unknown（绝不当 executed，不变量 3）。
      return { status: 'unknown', reason: 'Malformed write response; effect unknown' };
    }
    if (parsed.code === 0) return { status: 'executed' };
    // code!=0 业务拒绝：明确未生效（NF-2.3）。脱敏 reason，绝不带完整 body / 凭证（不变量 4）。
    return { status: 'failed', reason: `ERP rejected the write (code ${parsed.code})` };
  }
  // 非 200：写命中限流 / 鉴权 / 参数 → 明确 failed（写不重试，区别于读，NF-2.2）。
  const cls = classifyHttpStatus(status); // 复用 v0.1.1 五分类拿脱敏 message
  return { status: 'failed', reason: cls.message };
}
