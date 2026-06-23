/**
 * 平台无关的薄 HTTP 客户端（NF-7.2）—— 只发 POST form-urlencoded + 超时。
 *
 * 不含签名 / 错误分类 / 业务解析（那是 hupun 层的事）：本层只发 POST、收文本、
 * 给状态码。重试由适配器经 withRetry 包（§4.4），错误分类在 classifyHupunError（§4.3），
 * 业务 JSON 解析在适配器（§4.5）——职责单一，便于测。用 Node 18+ 内置 fetch +
 * AbortSignal.timeout，不引 axios / got（边界文档 §3.3「依赖优先；薄 POST 无需重型框架」）。
 */

export interface HttpResponse {
  status: number; // HTTP 状态码
  body: string; // 原始响应文本（由上层 JSON.parse；本层不解析、不抛业务错）
}

/** fetch 类型（便于测试注入 stub；默认用全局 fetch）。 */
export type FetchFn = typeof fetch;

/**
 * POST form-urlencoded。超时用 AbortSignal.timeout（Node 18+）；外部取消信号经 signal
 * 透传，与超时信号用 AbortSignal.any 合并（任一触发即中断，沿用 v0.0.5 取消语义）。
 *
 * 本层不持有凭证：只收已编码好的 fields（已含 _sign），不碰 Secret（不变量 4）。
 */
export async function postForm(
  url: string,
  fields: Record<string, string>,
  opts: { timeoutMs: number; signal?: AbortSignal; fetchFn?: FetchFn },
): Promise<HttpResponse> {
  const body = new URLSearchParams(fields).toString(); // form-urlencoded 编码
  const timeoutSignal = AbortSignal.timeout(opts.timeoutMs); // SDK 原生超时
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, timeoutSignal]) // 外部取消 + 超时合并
    : timeoutSignal;
  const doFetch = opts.fetchFn ?? fetch;
  const res = await doFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    signal,
  });
  return { status: res.status, body: await res.text() };
}
