import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ShopifyAdapter } from './adapter.js';
import { UnknownWriteError } from '../writeOutcome.js';

/**
 * 真实 Shopify dev store 连通性冒烟（受 env gate，验收 1-5 / NF-5.2）——非单测前提。
 *
 * 仅当 env 同时有 SHOPIFY_SHOP / SHOPIFY_ACCESS_TOKEN 时跑：对真实 dev store 商品发查询验证
 * 端到端可达，并供冒烟期核实「query / mutation 字段名 / 价格单位 / 币种 / 库存 location 语义 /
 * api 稳定版 / @idempotent 是否必填」这类事实基线（spec §10-4）。无凭证则 test.skip 自动跳过、
 * 不阻塞 CI（不依赖真实交互测正确性）。
 *
 * 用法（PowerShell 示例）：
 *   $env:SHOPIFY_SHOP="your-store.myshopify.com"; $env:SHOPIFY_ACCESS_TOKEN="shpat_...";
 *   $env:SHOPIFY_SMOKE_ITEM="真实商品 id"; npm test
 */

const shop = process.env.SHOPIFY_SHOP;
const accessToken = process.env.SHOPIFY_ACCESS_TOKEN;
const hasCreds = !!shop && !!accessToken;

function makeAdapter(over: { writeTimeoutMs?: number } = {}): ShopifyAdapter {
  return new ShopifyAdapter({
    shop: shop!,
    accessToken: accessToken!,
    apiVersion: process.env.SHOPIFY_API_VERSION ?? '2026-04',
    timeoutMs: Number(process.env.SHOPIFY_TIMEOUT_MS ?? 10000),
    writeTimeoutMs: over.writeTimeoutMs ?? Number(process.env.SHOPIFY_WRITE_TIMEOUT_MS ?? 8000),
    retry: { maxRetries: 2, baseDelayMs: 500, maxDelayMs: 8000 },
  });
}

test(
  'smoke：真实 Shopify 查询端到端可达（有凭证才跑，验收 1）',
  { skip: hasCreds ? false : 'no SHOPIFY_SHOP / SHOPIFY_ACCESS_TOKEN; skipping live smoke' },
  async () => {
    const adapter = makeAdapter();
    const id = process.env.SHOPIFY_SMOKE_ITEM ?? '';
    // 端到端：JSON POST → 双层错误 → 映射。返回 Product 或 null（查不到也算可达，安全态）。
    const product = await adapter.get(id);
    assert.ok(product === null || typeof product.id === 'string');
    if (product) {
      console.error('[smoke] product:', JSON.stringify(product));
    } else {
      console.error('[smoke] reachable; item not found (null) — 安全态');
    }
  },
);

/**
 * 真实写冒烟（受 env gate + 显式 opt-in，验收 2 / 3 / 4 / 5）。
 *
 * 仅当 SHOPIFY_SHOP / SHOPIFY_ACCESS_TOKEN / SHOPIFY_SMOKE_ITEM 齐全且 SHOPIFY_SMOKE_WRITE=1 时跑——
 * 对【测试商品】小幅可逆改价 + 即时 undo 还原，冒烟期核实 mutation 字段 / 价格单位 / 三态。真实写有
 * 副作用，故额外要求 SHOPIFY_SMOKE_WRITE 显式开启，避免误改真实数据。无凭证 / 未开启 → 自动跳过。
 *
 * 用法（PowerShell）：
 *   $env:SHOPIFY_SHOP="..."; $env:SHOPIFY_ACCESS_TOKEN="..."; $env:SHOPIFY_SMOKE_ITEM="商品 id";
 *   $env:SHOPIFY_SMOKE_WRITE="1"; npm test
 */
const writeSmokeOn = hasCreds && !!process.env.SHOPIFY_SMOKE_ITEM && process.env.SHOPIFY_SMOKE_WRITE === '1';

test(
  'smoke：真实改价 + 即时 undo 还原（显式 opt-in 才跑，对测试商品小幅可逆改动，验收 2/3/4）',
  {
    skip: writeSmokeOn
      ? false
      : 'set SHOPIFY_SHOP/SHOPIFY_ACCESS_TOKEN/SHOPIFY_SMOKE_ITEM + SHOPIFY_SMOKE_WRITE=1 to run real write smoke',
  },
  async () => {
    const adapter = makeAdapter();
    const id = process.env.SHOPIFY_SMOKE_ITEM!;
    const before = await adapter.get(id);
    assert.ok(before, 'smoke write requires an existing test product'); // 测试商品须存在（before 取真实值，不变量 5）
    // 小幅可逆改动：+0.01 再还原回原值（after 回读真实平台值）。
    const bumped = Math.round((before!.price + 0.01) * 100) / 100;
    const afterWrite = await adapter.setPrice(id, bumped);
    console.error('[smoke-write] bumped:', JSON.stringify(afterWrite));
    assert.equal(afterWrite.price, bumped); // executed + 真实回读 after
    // 即时还原回 before.price（绝对设值），验证可逆（验收 3）。
    const restored = await adapter.setPrice(id, before!.price);
    assert.equal(restored.price, before!.price);
    console.error('[smoke-write] restored to original price', before!.price);
  },
);

test(
  'smoke：极短写超时 → UnknownWriteError 不重试（验收 5 / 不变量 3 / 4）',
  {
    skip: writeSmokeOn
      ? false
      : 'set SHOPIFY_* creds + SHOPIFY_SMOKE_ITEM + SHOPIFY_SMOKE_WRITE=1 to run timeout smoke',
  },
  async () => {
    const id = process.env.SHOPIFY_SMOKE_ITEM!;
    const before = await makeAdapter().get(id);
    assert.ok(before, 'timeout smoke requires an existing test product');
    // 写超时设为 1ms：mutation 必超时 → UnknownWriteError（写已发出但响应未达，保守暴露）。
    const adapter = makeAdapter({ writeTimeoutMs: 1 });
    await assert.rejects(
      () => adapter.setPrice(id, before!.price), // 设回原值——即便意外生效也无害（绝对设值）
      (e: Error) => e instanceof UnknownWriteError,
    );
    console.error('[smoke-timeout] write timed out → UnknownWriteError (effect unknown, not retried)');
  },
);
