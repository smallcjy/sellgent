/**
 * Shopify client_credentials token 获取（v0.2.1 辅助）—— 用 app 的 client_id / client_secret
 * 换 Admin API access token，免去手工 curl / 后台复制粘贴。
 *
 * 仅适用于自有 dev store 的 client_credentials 授权（首方 app 直连自己的店）：
 * POST https://<shop>/admin/oauth/access_token，form-urlencoded {grant_type, client_id, client_secret}，
 * 返回 {access_token, scope, expires_in}。这不是面向第三方商户的标准 OAuth 安装流（那需 redirect +
 * 授权码换 token，留待真正多商户场景）。
 *
 * 安全（NF-3.1 / 不变量 4）：client_secret 只进请求 body、access_token 只进返回值——绝不日志化、
 * 绝不进错误文案。失败只抛脱敏 message（不回显 secret / token / 完整响应）。用 Node 18+ 内置 fetch +
 * AbortSignal.timeout，不引 Shopify SDK（边界与 graphqlClient.ts 一致）。
 */

import type { FetchFn } from './graphqlClient.js';

export interface ShopifyTokenResult {
  /** Admin API access token（client_credentials 授权为 shpua_ 前缀）。绝不日志化（不变量 4 / NF-3.1）。 */
  accessToken: string;
  /** 授权 scope 字符串（空格分隔）。用于核实 read_products / write_products 等是否齐全。 */
  scope: string;
  /** 有效期（秒）。client_credentials token 通常 ~86400s（1 天），到期需重新获取。 */
  expiresIn: number;
}

export interface FetchTokenOptions {
  shop: string; // <shop>.myshopify.com
  clientId: string; // app 的 client_id（API key）
  clientSecret: string; // app 的 client_secret——只进 body，绝不日志化（NF-3.1）
  timeoutMs?: number; // 默认 10000
  fetchFn?: FetchFn; // 测试注入 stub
}

/**
 * 用 client_credentials 换 Admin API access token。
 *
 * 成功 → ShopifyTokenResult；HTTP 非 2xx / 响应缺 access_token / 网络超时 → 抛脱敏 Error
 * （绝不带 secret / token / 完整 body）。token 拿到后由调用方注入 SHOPIFY_ACCESS_TOKEN 等渠道，
 * 本函数不持久化、不写环境、不落盘（副作用交给调用方显式处理）。
 */
export async function fetchShopifyToken(opts: FetchTokenOptions): Promise<ShopifyTokenResult> {
  const url = `https://${opts.shop}/admin/oauth/access_token`;
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: opts.clientId,
    client_secret: opts.clientSecret, // 只进 body（NF-3.1）
  });
  const doFetch = opts.fetchFn ?? fetch;

  let res: Awaited<ReturnType<FetchFn>>;
  try {
    res = await doFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10000),
    });
  } catch {
    // 网络断 / 超时：不透出底层错误（可能含 url / 凭证片段），只给脱敏文案（NF-3.1）。
    throw new Error('Shopify token request failed (network/timeout)');
  }

  const text = await res.text();
  if (!res.ok) {
    // 4xx/5xx：不回显完整 body（可能含敏感片段），只带状态码（NF-3.1）。
    throw new Error(`Shopify token request rejected (HTTP ${res.status})`);
  }

  let json: { access_token?: unknown; scope?: unknown; expires_in?: unknown };
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error('Shopify token response was not valid JSON');
  }
  if (typeof json.access_token !== 'string' || json.access_token === '') {
    throw new Error('Shopify token response missing access_token');
  }

  return {
    accessToken: json.access_token, // 只进返回值，绝不日志化（不变量 4）
    scope: typeof json.scope === 'string' ? json.scope : '',
    expiresIn: typeof json.expires_in === 'number' ? json.expires_in : 0,
  };
}

/** scope 字符串是否含某权限（空格分隔精确匹配，避免 read_products 误配 read_product_xxx）。 */
export function hasScope(scope: string, name: string): boolean {
  return scope.split(/[\s,]+/).includes(name);
}
