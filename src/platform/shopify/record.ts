/**
 * 回归 fixture 录制脚本（v0.3.0，§4.6 / 验收 V-20；写路径录制为测试流程优化新增）——
 * **受 env gate，绝不在 CI / 无凭证环境运行**。
 *
 * 从真实 dev store 刷新 __fixtures__/regression.json 里的成功路径 body：
 *   - 只读（SHOPIFY_RECORD=1 即可）：product_ok / list_page1。
 *   - 写路径（额外要求 SHOPIFY_RECORD_WRITE=1）：price_ok / stock_ok —— 对 SHOPIFY_SMOKE_ITEM
 *     指定的测试商品做一次微小可逆改动（价格 +0.01 / 库存原值不变，绝对设值），捕获真实响应体后
 *     【立即还原】，镜像 smoke.test.ts 已验证过的写冒烟+undo 模式，不留真实副作用。
 * 全程【强制脱敏】：access token、cursor、真实 GID 数字段一律替换为固定占位符。
 * 错误码 fixture（err_*）是手工构造的协议形态、不依赖真实店，录制不动它们。
 *
 * 安全（NF-3.1 / 不变量 4）：token 只进请求头、绝不写进 fixture；输出前正则强制扫描 shpat_ / shpss_ /
 * cursor 残留，命中即中止并报错（绝不落盘带凭证的 fixture）。写路径额外要求独立 opt-in
 * （SHOPIFY_RECORD_WRITE=1），避免录制脚本意外对真实店发起写。
 *
 * 用法（PowerShell，仅本地手动跑）：
 *   只读录制：
 *   $env:SHOPIFY_RECORD="1"; $env:SHOPIFY_SHOP="x.myshopify.com"; $env:SHOPIFY_ACCESS_TOKEN="shpat_...";
 *   $env:SHOPIFY_SMOKE_ITEM="<真实商品 id>"; npx tsx src/platform/shopify/record.ts
 *
 *   附加写路径录制（额外要求 SHOPIFY_RECORD_WRITE=1，会对测试商品做一次真实可逆改价+还原）：
 *   $env:SHOPIFY_RECORD="1"; $env:SHOPIFY_RECORD_WRITE="1"; $env:SHOPIFY_SHOP="x.myshopify.com";
 *   $env:SHOPIFY_ACCESS_TOKEN="shpat_..."; $env:SHOPIFY_SMOKE_ITEM="<真实商品 id>";
 *   npx tsx src/platform/shopify/record.ts
 *
 * 不设 SHOPIFY_RECORD=1 → 直接退出（防误跑）。
 */

import 'dotenv/config'; // 读 .env（与 config.ts / fetchToken.cli.ts 同源，不覆盖已有 shell 环境变量）
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { gqlPost } from './graphqlClient.js';
import {
  toGid,
  fromGid,
  listVars,
  resolveRawWriteRef,
  priceVars,
  stockVars,
  PRODUCT_QUERY,
  LIST_QUERY,
  PRICE_MUTATION,
  STOCK_MUTATION,
} from './gid.js';
import { redact, assertClean } from './recordUtils.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(__dirname, '__fixtures__', 'regression.json');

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

  // 刷新只读成功路径 body（query + list 首页）。错误码 fixture 保留手工构造（不依赖真实店，难以安全复现）。
  const prod = await gqlPost(url, { query: PRODUCT_QUERY, variables: { id: toGid(item, 'Product') } }, { token, timeoutMs });
  existing.product_ok = JSON.parse(redact(prod.body, token));

  const list = await gqlPost(url, { query: LIST_QUERY, variables: listVars(1, null) }, { token, timeoutMs });
  existing.list_page1 = JSON.parse(redact(list.body, token));

  // 写路径录制（额外要求 SHOPIFY_RECORD_WRITE=1）：微小可逆改价/改库存 → 捕获真实 mutation 响应 → 立即还原。
  if (process.env.SHOPIFY_RECORD_WRITE === '1') {
    await recordWriteFixtures(existing, url, item, token, timeoutMs);
  } else {
    console.error('SHOPIFY_RECORD_WRITE!=1; skipping write-path fixtures (price_ok/stock_ok stay as-is).');
  }

  const text = JSON.stringify(existing, null, 2) + '\n';
  assertClean(text); // 落盘前强制脱敏自检
  await writeFile(FIXTURES, text, 'utf-8');
  console.error(`Recorded fixtures to ${FIXTURES} (redacted).`);
}

/**
 * 录制写路径成功 fixture（price_ok / stock_ok）—— 镜像 smoke.test.ts 写冒烟模式：
 * 读当前值 → 微小可逆改动 → 捕获真实响应体 → 立即还原为原值。全程用真实商品，绝不留副作用。
 */
async function recordWriteFixtures(
  existing: Record<string, unknown>,
  url: string,
  item: string,
  token: string,
  timeoutMs: number,
): Promise<void> {
  const before = await gqlPost(url, { query: PRODUCT_QUERY, variables: { id: toGid(item, 'Product') } }, { token, timeoutMs });
  const beforeProduct = (JSON.parse(before.body) as any)?.data?.product;
  const ref = resolveRawWriteRef(beforeProduct, { productId: item });
  if (!ref.variantId || !ref.inventoryItemId || !ref.locationId) {
    console.error('Skipping write-path fixtures: could not resolve variant/inventoryItem/location for SHOPIFY_SMOKE_ITEM.');
    return;
  }
  const variant = beforeProduct.variants.nodes.find((v: any) => v.id === ref.variantId);
  const currentPrice = Number(variant.price);
  // currentStock 直接复用 resolveRawWriteRef 已解出的 currentAvailable（真实协议核对新增，changeFromQuantity
  // 须要），不再重复手动解析 level.quantities（减少重复逻辑）。
  if (ref.currentAvailable === undefined) {
    console.error('Skipping write-path stock fixture: could not resolve currentAvailable for SHOPIFY_SMOKE_ITEM.');
    return;
  }
  const currentStock = ref.currentAvailable;

  // 改价：+0.01 捕获响应，立即还原。
  const bumpedPrice = Math.round((currentPrice + 0.01) * 100) / 100;
  const priceRes = await gqlPost(
    url,
    { query: PRICE_MUTATION, variables: priceVars(item, fromGid(ref.variantId), bumpedPrice) },
    { token, timeoutMs },
  );
  existing.price_ok = JSON.parse(redact(priceRes.body, token));
  await gqlPost(
    url,
    { query: PRICE_MUTATION, variables: priceVars(item, fromGid(ref.variantId), currentPrice) },
    { token, timeoutMs },
  ); // 还原（不校验响应，还原失败不应阻断录制；用户可另行核对）
  console.error(`Recorded price_ok (bumped ${currentPrice} -> ${bumpedPrice} -> restored ${currentPrice}).`);

  // 改库存：绝对设值为当前值（无净变化，捕获响应形状即可，无需还原额外一步）。
  // changeFromQuantity = currentStock（真实协议强制要求，CAS 比对当前真实值）；idempotencyKey 随本次调用生成。
  const stockRes = await gqlPost(
    url,
    {
      query: STOCK_MUTATION,
      variables: stockVars(
        fromGid(ref.inventoryItemId),
        fromGid(ref.locationId),
        currentStock,
        currentStock,
        randomUUID(),
      ),
    },
    { token, timeoutMs },
  );
  existing.stock_ok = JSON.parse(redact(stockRes.body, token));
  console.error(`Recorded stock_ok (set to current value ${currentStock}, no net change).`);
}

main().catch((err) => {
  console.error('record failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
