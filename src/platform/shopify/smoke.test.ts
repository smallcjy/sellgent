import 'dotenv/config'; // 读 .env（与 config.ts / fetchToken.cli.ts 同源，不覆盖已有 shell 环境变量）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ShopifyAdapter } from './adapter.js';
import { ShopifyOrderAdapter } from './orderAdapter.js';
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
    // v0.2.2 只读批量：小 page size 便于冒烟核实分页（真实上限 / cost 字段形状，§10-2）。
    rateLimit: { estimatedListPageCost: 50, maxReadConcurrency: 3, maxBackoffMs: 30_000 },
    pagination: { defaultPageSize: Number(process.env.SHOPIFY_PAGE_SIZE ?? 50) },
    onProgress: (info) => console.error('[smoke-list] progress:', JSON.stringify(info)),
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

test(
  'smoke：真实批量 / 全量 list 端到端可达（只读，无副作用，验收 1）',
  { skip: hasCreds ? false : 'no SHOPIFY_SHOP / SHOPIFY_ACCESS_TOKEN; skipping live list smoke' },
  async () => {
    const adapter = makeAdapter();
    // 只读全量：游标分页拉至 hasNextPage=false（核实 products 连接 / pageInfo / extensions.cost 形状）。
    const all = await adapter.list();
    assert.ok(Array.isArray(all));
    for (const p of all) {
      assert.equal(typeof p.id, 'string');
      assert.equal(typeof p.price, 'number');
      assert.equal(typeof p.stock, 'number');
    }
    console.error(`[smoke-list] fetched ${all.length} product(s) via cursor pagination`);
    // 批量读指定（取前两个真实 id 回读）——动态并发池端到端。
    if (all.length > 0) {
      const ids = all.slice(0, 2).map((p) => p.id);
      const batch = await adapter.list({ ids });
      assert.equal(batch.length, ids.length);
      console.error('[smoke-list] batch read by ids OK:', JSON.stringify(ids));
    }
  },
);

/**
 * 订单冒烟（v0.3.2 CP12，验收 V-16）—— 沿用商品线同一 env gate（SHOPIFY_SHOP / SHOPIFY_ACCESS_TOKEN）。
 * 只读：listOrders / getOrder 端到端核实 orders 连接 / pageInfo / 状态过滤下推真实生效。
 */
function makeOrderAdapter(over: { writeTimeoutMs?: number } = {}): ShopifyOrderAdapter {
  return new ShopifyOrderAdapter({
    shop: shop!,
    accessToken: accessToken!,
    apiVersion: process.env.SHOPIFY_API_VERSION ?? '2026-04',
    timeoutMs: Number(process.env.SHOPIFY_TIMEOUT_MS ?? 10000),
    writeTimeoutMs: over.writeTimeoutMs ?? Number(process.env.SHOPIFY_WRITE_TIMEOUT_MS ?? 8000),
    retry: { maxRetries: 2, baseDelayMs: 500, maxDelayMs: 8000 },
    rateLimit: { estimatedListPageCost: 50, maxBackoffMs: 30_000 },
    pagination: { defaultPageSize: Number(process.env.SHOPIFY_PAGE_SIZE ?? 50) },
    onProgress: (info) => console.error('[smoke-orders] progress:', JSON.stringify(info)),
  });
}

test(
  'smoke：真实订单只读端到端可达（listOrders + 状态过滤下推，只读，无副作用，验收 1/2）',
  { skip: hasCreds ? false : 'no SHOPIFY_SHOP / SHOPIFY_ACCESS_TOKEN; skipping live order-read smoke' },
  async () => {
    const orderAdapter = makeOrderAdapter();
    // 只读全量（小上限即止，避免真实店订单量大时冒烟过慢）：核实 orders 连接 / pageInfo 形状。
    const all = await orderAdapter.listOrders({ limit: 5 });
    assert.ok(Array.isArray(all));
    for (const o of all) {
      assert.equal(typeof o.id, 'string');
      assert.equal(typeof o.name, 'string');
      assert.ok(['unfulfilled', 'partial', 'fulfilled', 'on_hold', 'cancelled'].includes(o.status));
    }
    console.error(`[smoke-orders] fetched ${all.length} order(s)`);
    // 状态过滤下推真实核实：unfulfilled 过滤后返回的订单均非 fulfilled/cancelled（真实店语义核实）。
    const unfulfilled = await orderAdapter.listOrders({ status: 'unfulfilled', limit: 5 });
    for (const o of unfulfilled) {
      assert.notEqual(o.status, 'fulfilled');
      assert.notEqual(o.status, 'cancelled');
    }
    console.error(`[smoke-orders] unfulfilled filter returned ${unfulfilled.length} order(s)`);
    // 按 id 回读（若有真实订单）——单订单 query 端到端。
    if (all.length > 0) {
      const one = await orderAdapter.getOrder(all[0].id);
      assert.ok(one === null || one.id === all[0].id);
      console.error('[smoke-orders] getOrder by id OK:', all[0].id);
    }
  },
);

/**
 * 真实履约写冒烟（v0.3.2 CP12，验收 V-16）——**受额外显式 opt-in 保护**（不同于商品改价可即时 undo，
 * 履约在平台侧不可逆：fulfillmentCancel 是新写而非撤销，会再开一张履约单，绝非幂等还原）。
 *
 * 默认（即便有凭证）也不自动对真实订单发履约——只做只读核实「存在可履约订单」，并在注释里
 * 说明手动履约冒烟的触发方式。仅当 SHOPIFY_SMOKE_ORDER（真实未履约订单 id）+ SMOKE_ALLOW_FULFILLMENT=1
 * 同时显式设置才真正调用 fulfillOrder（一次性真实发货，测试者须自行承担该副作用）。
 *
 * 用法（PowerShell，仅本地手动、明确知晓会真实发货时才设）：
 *   $env:SHOPIFY_SHOP="..."; $env:SHOPIFY_ACCESS_TOKEN="..."; $env:SHOPIFY_SMOKE_ORDER="真实未履约订单 id";
 *   $env:SMOKE_ALLOW_FULFILLMENT="1"; npm test
 */
const smokeOrderId = process.env.SHOPIFY_SMOKE_ORDER;
const fulfillmentSmokeOn = hasCreds && !!smokeOrderId && process.env.SMOKE_ALLOW_FULFILLMENT === '1';

test(
  'smoke：真实履约（不可逆真实写，须显式 SMOKE_ALLOW_FULFILLMENT=1 才跑，验收 2）',
  {
    skip: fulfillmentSmokeOn
      ? false
      : 'set SHOPIFY_SHOP/SHOPIFY_ACCESS_TOKEN/SHOPIFY_SMOKE_ORDER + SMOKE_ALLOW_FULFILLMENT=1 to run real (irreversible) fulfillment smoke — intentionally NOT run by default to avoid shipping a real order on every smoke run',
  },
  async () => {
    const orderAdapter = makeOrderAdapter();
    const id = smokeOrderId!;
    const before = await orderAdapter.getOrder(id);
    assert.ok(before, 'fulfillment smoke requires an existing test order');
    assert.notEqual(before!.status, 'fulfilled'); // 须是未履约测试订单，避免误重复履约
    const after = await orderAdapter.fulfillOrder(id); // ★ 真实不可逆写：立刻实际发货
    assert.equal(after.status, 'fulfilled');
    console.error('[smoke-fulfillment] fulfilled order', id, '-> status', after.status);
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
  'smoke：真实改库存 + 即时 undo 还原（显式 opt-in 才跑，对测试商品小幅可逆改动，验收 2/3/4）',
  {
    skip: writeSmokeOn
      ? false
      : 'set SHOPIFY_SHOP/SHOPIFY_ACCESS_TOKEN/SHOPIFY_SMOKE_ITEM + SHOPIFY_SMOKE_WRITE=1 to run real stock write smoke',
  },
  async () => {
    // 本测试是这次真实协议漂移 bug 暴露出的空白补丁：改价冒烟一直有、改库存冒烟一直没有——
    // inventorySetQuantities 的两处真实强制要求（changeFromQuantity / @idempotent 指令）正是
    // 因为缺一次真实网络验证才潜伏到现在才暴露（见 platform_api_reference.md 核对记录）。
    const adapter = makeAdapter();
    const id = process.env.SHOPIFY_SMOKE_ITEM ?? '';
    const before = await adapter.get(id);
    assert.ok(before, 'smoke stock write requires an existing test product');
    // 小幅可逆改动：+1 再还原回原值（after 回读真实平台值）。
    const bumped = before!.stock + 1;
    const afterWrite = await adapter.setStock(id, bumped);
    console.error('[smoke-write] stock bumped:', JSON.stringify(afterWrite));
    assert.equal(afterWrite.stock, bumped); // executed + 真实回读 after
    // 即时还原回 before.stock（绝对设值），验证可逆（验收 3）。
    const restored = await adapter.setStock(id, before!.stock);
    assert.equal(restored.stock, before!.stock);
    console.error('[smoke-write] restored to original stock', before!.stock);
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

/**
 * 真实创建 + location 解析冒烟（v0.5.3，修复创建阻塞 bug 的强制第二闸门）——**受额外显式 opt-in
 * 保护**（创建真实商品有副作用：会在 dev store 建出一个 draft 实体，需手动到后台删除）。
 *
 * 这条冒烟正是本次 bug 暴露出的空白补丁：v0.5.1/5.2 只对 create 做了 mock 测试，从未用真实凭证
 * 跑通「带初始库存的创建」——`inventoryQuantities[].locationId` 必须是真实数字 location GID 这一
 * 协议事实（LLM 杜撰 "MAIN" → INVALID_VARIABLE 整体拒绝）正因缺一次真实网络验证才潜伏到线上。
 * 本测试端到端核实：`LOCATIONS_QUERY` 真实可达 + `extractDefaultLocationId` 解析出真实 location +
 * `productSet` 带该 location 的 inventoryQuantities 真实建成（executed）。
 *
 * 仅当 SHOPIFY_SHOP / SHOPIFY_ACCESS_TOKEN 齐全且 SHOPIFY_SMOKE_CREATE=1 时跑。默认不跑（避免每次
 * 冒烟都在 dev store 建垃圾商品）。建成后打印新商品 id，测试者须自行到 Shopify 后台删除该测试商品。
 *
 * 用法（PowerShell，仅本地手动、明确知晓会建出真实 draft 商品时才设）：
 *   $env:SHOPIFY_SHOP="..."; $env:SHOPIFY_ACCESS_TOKEN="..."; $env:SHOPIFY_SMOKE_CREATE="1"; npm test
 */
const createSmokeOn = hasCreds && process.env.SHOPIFY_SMOKE_CREATE === '1';

test(
  'smoke：真实创建带初始库存 → 先解析店铺默认 location 再 productSet（v0.5.3 bug 修复第二闸门）',
  {
    skip: createSmokeOn
      ? false
      : 'set SHOPIFY_SHOP/SHOPIFY_ACCESS_TOKEN + SHOPIFY_SMOKE_CREATE=1 to run real product-create smoke (creates a real draft product you must delete afterwards)',
  },
  async () => {
    const adapter = makeAdapter();
    // 单 variant + 初始库存但【不给 locationId】——正是线上失败的场景：适配器须先跑 LOCATIONS_QUERY
    // 解析真实 location，绝不让上层杜撰（原则 2）。若解析 / 创建任一失败，测试即暴露协议漂移。
    const uniqueSku = `SMOKE-CREATE-${Date.now()}`;
    const created = await adapter.create({
      title: `agent-smoke-create ${uniqueSku}`,
      description: 'v0.5.3 smoke: created by automation; delete after verifying.',
      productType: 'test',
      tags: ['test', 'automation', 'smoke'],
      variants: [{ sku: uniqueSku, price: 9.99, weightKg: 0.5, inventory: [{ quantity: 3 }] }],
    });
    assert.equal(typeof created.id, 'string');
    assert.ok(created.id.length > 0);
    assert.equal(created.title, `agent-smoke-create ${uniqueSku}`);
    // 回读到的库存应落在解析出的默认 location（executed + 真实回读）。
    console.error(
      '[smoke-create] created product id=%s stock=%d — DELETE this test product in Shopify admin',
      created.id,
      created.stock,
    );
  },
);
