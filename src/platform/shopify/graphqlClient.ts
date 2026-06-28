/**
 * 薄 GraphQL-over-HTTP 客户端（v0.2.1，NF-7.2 / NF-3.1）—— 不复用 postForm。
 *
 * Shopify Admin API 是 JSON GraphQL + token 头，与万里牛 form-urlencoded + MD5 签名形态不同，
 * 强行复用 postForm（form 编码、无鉴权头）是负资产（路线 §3.5）。职责单一：JSON POST、组鉴权头、
 * 超时——不含错误分类（那是 errors.ts）、不含业务解析（那是适配器）。用 Node 18+ 内置 fetch +
 * AbortSignal.timeout + 裸 JSON，不引 Shopify SDK / graphql-request / Apollo（边界文档 §3.3）。
 */

export type FetchFn = typeof fetch;

export interface GqlResponse {
  status: number; // HTTP 状态码
  body: string; // 原始响应文本（由上层 JSON.parse；本层不解析、不抛业务错）
}

/**
 * GraphQL over HTTP：JSON POST {query, variables} + X-Shopify-Access-Token 头 + 超时。
 *
 * token 只进请求头、绝不进 body / 返回值 / 日志（不变量 4 / NF-3.1）；本层不持久化任何请求 / 响应。
 * 超时用 AbortSignal.timeout，外部取消信号经 signal 与超时信号合并（任一触发即中断，
 * 沿用 v0.0.5 取消语义 + v0.1.1 postForm 形态）。
 *
 * 本层不做错误分类、不抛业务错——超时 / 网络断时 fetch 自身抛错，由上层（适配器 mutate / get）catch。
 */
export async function gqlPost(
  url: string, // https://<shop>.myshopify.com/admin/api/<version>/graphql.json
  payload: { query: string; variables?: Record<string, unknown> },
  opts: { token: string; timeoutMs: number; signal?: AbortSignal; fetchFn?: FetchFn },
): Promise<GqlResponse> {
  const timeoutSignal = AbortSignal.timeout(opts.timeoutMs); // SDK 原生超时
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, timeoutSignal]) // 外部取消 + 超时合并
    : timeoutSignal;
  const doFetch = opts.fetchFn ?? fetch;
  const res = await doFetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Access-Token': opts.token, // token 只进头（NF-3.1：绝不进 body / 日志 / 错误）
    },
    body: JSON.stringify(payload), // 裸 JSON，不引 GraphQL 客户端框架（NF-7.2）
    signal,
  });
  return { status: res.status, body: await res.text() };
}
