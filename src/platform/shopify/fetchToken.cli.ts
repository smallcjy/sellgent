/**
 * Shopify token 获取 CLI（v0.2.1 辅助）—— 跑 `npm run shopify:token`，用 app 的
 * client_id / client_secret 换 Admin API access token，免手工 curl。
 *
 * 读环境变量（沿用 dotenv/config，与 loadConfig 同源）：
 *   SHOPIFY_SHOP           必填  <shop>.myshopify.com
 *   SHOPIFY_CLIENT_ID      必填  app 的 client_id（Partner Dashboard → app → API credentials）
 *   SHOPIFY_CLIENT_SECRET  必填  app 的 client_secret（同上；绝不日志化，NF-3.1）
 *   SHOPIFY_TIMEOUT_MS     可选  默认 10000
 *
 * 输出：access_token / scope / expires_in 打到 stdout，并对常用 scope 做齐全提示。
 * 注意：本脚本只打印、不写 .env、不落盘——拿到 token 后由你手工填进 SHOPIFY_ACCESS_TOKEN
 * （避免脚本擅自改你的 .env / 凭证落盘到非预期位置）。
 */

import 'dotenv/config';
import { fetchShopifyToken, hasScope } from './token.js';

// write_products implies read_products; write_inventory implies read_inventory — Shopify only lists the
// explicitly-granted scope in the token response, not the implied read counterpart.
const REQUIRED_SCOPES = ['write_products', 'write_inventory'];

async function main(): Promise<void> {
  const shop = process.env.SHOPIFY_SHOP?.trim();
  const clientId = process.env.SHOPIFY_CLIENT_ID?.trim();
  const clientSecret = process.env.SHOPIFY_CLIENT_SECRET?.trim();

  const missing = [
    !shop && 'SHOPIFY_SHOP',
    !clientId && 'SHOPIFY_CLIENT_ID',
    !clientSecret && 'SHOPIFY_CLIENT_SECRET',
  ].filter(Boolean);
  if (missing.length > 0) {
    console.error(`缺少环境变量：${missing.join(', ')}。请在 .env 填好后重试（见 .env.example）。`);
    process.exit(1);
  }

  let result;
  try {
    result = await fetchShopifyToken({
      shop: shop!,
      clientId: clientId!,
      clientSecret: clientSecret!,
      timeoutMs: Number(process.env.SHOPIFY_TIMEOUT_MS) || 10000,
    });
  } catch (err) {
    // fetchShopifyToken 已脱敏（不含 secret/token），直接透出其 message。
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  console.log('\n✓ 获取成功。把下面这行填进 .env：\n');
  console.log(`SHOPIFY_ACCESS_TOKEN=${result.accessToken}\n`);
  console.log(`scope:       ${result.scope || '(空)'}`);
  console.log(`expires_in:  ${result.expiresIn}s（约 ${Math.round(result.expiresIn / 3600)}h，到期需重新获取）\n`);

  const lacking = REQUIRED_SCOPES.filter((s) => !hasScope(result.scope, s));
  if (lacking.length > 0) {
    console.log(`⚠ 缺少常用 scope：${lacking.join(', ')}`);
    console.log('  改价 / 改库存需 write_products / write_inventory。请在 app 配置里补齐 scope 后重新获取。\n');
  } else {
    console.log('✓ 改价 / 改库存所需 scope 齐全。\n');
  }
}

main();
