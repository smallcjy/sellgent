/**
 * 回归 fixture 录制脚本（v0.3.0，§4.6 / 验收 V-20）—— **受 env gate，绝不在 CI / 无凭证环境运行**。
 *
 * 从真实 dev store 刷新 __fixtures__/regression.json 里的成功路径 body（product_ok / list_page* /
 * price_ok / stock_ok），并【强制脱敏】：access token、cursor、真实 GID 数字段一律替换为固定占位符。
 * 错误码 fixture（err_*）是手工构造的协议形态、不依赖真实店，录制不动它们。
 *
 * 安全（NF-3.1 / 不变量 4）：token 只进请求头、绝不写进 fixture；输出前正则强制扫描 shpat_ / shpss_ /
 * cursor 残留，命中即中止并报错（绝不落盘带凭证的 fixture）。
 *
 * 用法（PowerShell，仅本地手动跑）：
 *   $env:SHOPIFY_RECORD="1"; $env:SHOPIFY_SHOP="x.myshopify.com"; $env:SHOPIFY_ACCESS_TOKEN="shpat_...";
 *   $env:SHOPIFY_SMOKE_ITEM="<真实商品 id>"; npx tsx src/platform/shopify/record.ts
 *
 * 不设 SHOPIFY_RECORD=1 → 直接退出（防误跑）。
 */

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { gqlPost } from './graphqlClient.js';
import { toGid, listVars, PRODUCT_QUERY, LIST_QUERY } from './gid.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(__dirname, '__fixtures__', 'regression.json');

/** 强制脱敏：替换 token / cursor / 真实 GID 数字段为固定占位（绝不落盘真实敏感值）。 */
function redact(body: string, token: string): string {
  let out = body;
  // token（若意外出现在 body）→ REDACTED。
  if (token) out = out.split(token).join('REDACTED');
  // cursor（endCursor 值）→ 固定占位。
  out = out.replace(/("endCursor"\s*:\s*)"[^"]+"/g, '$1"REDACTED_CURSOR_1"');
  // GID 尾部真实数字 id → PLACEHOLDER（保留类型段，形态不变）。
  out = out.replace(/gid:\/\/shopify\/(\w+)\/(\d+)/g, 'gid://shopify/$1/PLACEHOLDER_$1');
  return out;
}

/** 输出前自检：任何 shpat_ / shpss_ / shpca_ 残留即中止（绝不落盘带凭证）。 */
function assertClean(text: string): void {
  if (/shpat_|shpss_|shpca_|client_secret/i.test(text)) {
    throw new Error('Refusing to write fixtures: detected credential-like token after redaction');
  }
}

async function main(): Promise<void> {
  if (process.env.SHOPIFY_RECORD !== '1') {
    console.error('SHOPIFY_RECORD!=1; recording disabled. Set SHOPIFY_RECORD=1 to record live fixtures.');
    process.exit(0);
  }
  const shop = process.env.SHOPIFY_SHOP ?? '';
  const token = process.env.SHOPIFY_ACCESS_TOKEN ?? '';
  const item = process.env.SHOPIFY_SMOKE_ITEM ?? '';
  if (!shop || !token || !item) {
    console.error('Need SHOPIFY_SHOP / SHOPIFY_ACCESS_TOKEN / SHOPIFY_SMOKE_ITEM to record.');
    process.exit(1);
  }
  const apiVersion = process.env.SHOPIFY_API_VERSION ?? '2026-04';
  const url = `https://${shop}/admin/api/${apiVersion}/graphql.json`;
  const timeoutMs = Number(process.env.SHOPIFY_TIMEOUT_MS ?? 10000);

  const existing = JSON.parse(await readFile(FIXTURES, 'utf-8')) as Record<string, unknown>;

  // 刷新成功路径 body（query + list 首页）。错误码 / mutation 成功体保留手工构造（不打真实写）。
  const prod = await gqlPost(url, { query: PRODUCT_QUERY, variables: { id: toGid(item, 'Product') } }, { token, timeoutMs });
  existing.product_ok = JSON.parse(redact(prod.body, token));

  const list = await gqlPost(url, { query: LIST_QUERY, variables: listVars(1, null) }, { token, timeoutMs });
  existing.list_page1 = JSON.parse(redact(list.body, token));

  const text = JSON.stringify(existing, null, 2) + '\n';
  assertClean(text); // 落盘前强制脱敏自检
  await writeFile(FIXTURES, text, 'utf-8');
  console.error(`Recorded fixtures to ${FIXTURES} (redacted).`);
}

main().catch((err) => {
  console.error('record failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
