/**
 * 订单线回归 fixture 录制脚本（测试流程优化新增）—— **受 env gate，绝不在 CI / 无凭证环境运行**。
 *
 * 从真实 dev store 刷新 __fixtures__/orders.json 里的**只读**成功路径 body：
 *   - order_unfulfilled 等价物：按 SHOPIFY_SMOKE_ORDER 指定的真实订单单条 query。
 *   - orders_list_page1 等价物：订单列表首页（游标分页首页，小 page size）。
 *
 * 履约类 fixture（fulfillment_created / order_already_fulfilled / fulfillment_already /
 * orders_list_page2_fail）保留手写协议形态——这些是错误态 / 一次性不可逆状态（履约无法安全反复
 * 真实复现），录制成本高，与商品线 err_* 同为已知局限，不纳入本脚本范围（见 orders.json 顶部注释）。
 *
 * 全程【强制脱敏】：access token、cursor、真实 GID 数字段一律替换为固定占位符（复用
 * recordUtils.ts，与商品线 record.ts 字节一致的脱敏规则）。
 *
 * 用法（PowerShell，仅本地手动跑）：
 *   $env:SHOPIFY_RECORD="1"; $env:SHOPIFY_SHOP="x.myshopify.com"; $env:SHOPIFY_ACCESS_TOKEN="shpat_...";
 *   $env:SHOPIFY_SMOKE_ORDER="<真实未履约订单 id>"; npx tsx src/platform/shopify/orderRecord.ts
 *
 * 不设 SHOPIFY_RECORD=1 → 直接退出（防误跑）。本脚本只读，无需 SHOPIFY_RECORD_WRITE。
 */

import 'dotenv/config'; // 读 .env（与 config.ts / fetchToken.cli.ts 同源，不覆盖已有 shell 环境变量）
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { gqlPost } from './graphqlClient.js';
import { toGid } from './gid.js';
import { ORDER_QUERY, ORDERS_QUERY } from './orderGid.js';
import { redact, assertClean } from './recordUtils.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(__dirname, '__fixtures__', 'orders.json');

async function main(): Promise<void> {
  if (process.env.SHOPIFY_RECORD !== '1') {
    console.error('SHOPIFY_RECORD!=1; recording disabled. Set SHOPIFY_RECORD=1 to record live fixtures.');
    process.exit(0);
  }
  const shop = process.env.SHOPIFY_SHOP ?? '';
  const token = process.env.SHOPIFY_ACCESS_TOKEN ?? '';
  const orderId = process.env.SHOPIFY_SMOKE_ORDER ?? '';
  if (!shop || !token || !orderId) {
    console.error('Need SHOPIFY_SHOP / SHOPIFY_ACCESS_TOKEN / SHOPIFY_SMOKE_ORDER to record.');
    process.exit(1);
  }
  const apiVersion = process.env.SHOPIFY_API_VERSION ?? '2026-04';
  const url = `https://${shop}/admin/api/${apiVersion}/graphql.json`;
  const timeoutMs = Number(process.env.SHOPIFY_TIMEOUT_MS ?? 10000);

  const existing = JSON.parse(await readFile(FIXTURES, 'utf-8')) as Record<string, unknown>;

  // 单订单只读录制：捕获真实 order query 响应体，映射到 order_unfulfilled key（不管其真实状态是
  // 什么，key 名沿用既有约定；若该订单已履约，响应形状仍具代表性，可核实字段名 / 状态枚举）。
  const order = await gqlPost(
    url,
    { query: ORDER_QUERY, variables: { id: toGid(orderId, 'Order') } },
    { token, timeoutMs },
  );
  existing.order_unfulfilled = JSON.parse(redact(order.body, token));

  // 订单列表首页只读录制：小 page size，核实 orders 连接 / pageInfo 真实形状。
  const list = await gqlPost(
    url,
    { query: ORDERS_QUERY, variables: { first: 1, after: null, query: null, sortKey: 'CREATED_AT' } },
    { token, timeoutMs },
  );
  existing.orders_list_page1 = JSON.parse(redact(list.body, token));

  const text = JSON.stringify(existing, null, 2) + '\n';
  assertClean(text); // 落盘前强制脱敏自检
  await writeFile(FIXTURES, text, 'utf-8');
  console.error(`Recorded order fixtures to ${FIXTURES} (redacted).`);
  console.error(
    'Note: fulfillment_created / order_already_fulfilled / fulfillment_already / orders_list_page2_fail ' +
      'remain hand-authored (error/irreversible states) — not touched by this script.',
  );
}

main().catch((err) => {
  console.error('orderRecord failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
