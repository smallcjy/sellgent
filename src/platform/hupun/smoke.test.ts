import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HupunAdapter } from './adapter.js';

/**
 * 真实连通性冒烟（受 env gate，验收 2 / 10 / NF-5.2）——非单测前提。
 *
 * 仅当 env 同时有 ERP_APP_KEY / ERP_SECRET 时跑：对真实商品发查询验证端到端可达，
 * 并供冒烟期核实「查询接口路径 / 字段名 / 价格单位（分 vs 元）/ 错误码归类」这类事实基线
 * （spec §6 开放问题）。无凭证则 test.skip 自动跳过、不阻塞 CI（不依赖真实交互测正确性）。
 *
 * 用法（PowerShell 示例）：
 *   $env:ERP_APP_KEY="..."; $env:ERP_SECRET="..."; $env:ERP_SMOKE_ITEM="真实SKU"; npm test
 */

const appKey = process.env.ERP_APP_KEY;
const secret = process.env.ERP_SECRET;
const hasCreds = !!appKey && !!secret;

test(
  'smoke：真实 ERP 查询端到端可达（有凭证才跑）',
  { skip: hasCreds ? false : 'no ERP_APP_KEY / ERP_SECRET; skipping live smoke' },
  async () => {
    const adapter = new HupunAdapter({
      appKey: appKey!,
      secret: secret!,
      baseURL: process.env.ERP_BASE_URL ?? 'https://open-api.hupun.com/api',
      timeoutMs: Number(process.env.ERP_TIMEOUT_MS ?? 10000),
      retry: { maxRetries: 2, baseDelayMs: 500, maxDelayMs: 8000 },
    });
    const itemCode = process.env.ERP_SMOKE_ITEM ?? '';
    // 端到端：签名 → POST → 解析 → 映射。返回 Product 或 null（查不到也算可达，安全态）。
    const product = await adapter.get(itemCode);
    // 不强断言命中真实商品（itemCode 可能不存在）；只断言链路返回合法形态、不抛未捕获异常。
    assert.ok(product === null || typeof product.id === 'string');
    if (product) {
      console.error('[smoke] product:', JSON.stringify(product));
    } else {
      console.error('[smoke] reachable; item not found (null) — 安全态');
    }
  },
);

/**
 * 真实写冒烟（受 env gate + 显式 opt-in，验收 14 / §6-10 / spec §4.5.2）。
 *
 * 仅当 ERP_APP_KEY / ERP_SECRET / ERP_SMOKE_ITEM 齐全且 ERP_SMOKE_WRITE=1 时跑——
 * 对【测试商品】小幅可逆改价 + 即时 undo 还原 + 留痕可查，冒烟期核实写接口 path / 字段 /
 * 单位 / 幂等能力 / 写重放安全性（spec §10-3~6）。真实写有副作用，故额外要求 ERP_SMOKE_WRITE
 * 显式开启，避免误改真实经营数据。无凭证 / 未开启 → 自动跳过、不阻塞 CI。
 *
 * 用法（PowerShell）：
 *   $env:ERP_APP_KEY="..."; $env:ERP_SECRET="..."; $env:ERP_SMOKE_ITEM="测试SKU";
 *   $env:ERP_SMOKE_WRITE="1"; npm test
 */
const writeSmokeOn = hasCreds && !!process.env.ERP_SMOKE_ITEM && process.env.ERP_SMOKE_WRITE === '1';

test(
  'smoke：真实改价 + 即时 undo 还原（显式 opt-in 才跑，对测试商品小幅可逆改动）',
  {
    skip: writeSmokeOn
      ? false
      : 'set ERP_APP_KEY/ERP_SECRET/ERP_SMOKE_ITEM + ERP_SMOKE_WRITE=1 to run real write smoke',
  },
  async () => {
    const adapter = new HupunAdapter({
      appKey: appKey!,
      secret: secret!,
      baseURL: process.env.ERP_BASE_URL ?? 'https://open-api.hupun.com/api',
      timeoutMs: Number(process.env.ERP_TIMEOUT_MS ?? 10000),
      writeTimeoutMs: Number(process.env.ERP_WRITE_TIMEOUT_MS ?? 8000),
      retry: { maxRetries: 2, baseDelayMs: 500, maxDelayMs: 8000 },
    });
    const itemCode = process.env.ERP_SMOKE_ITEM!;
    const before = await adapter.get(itemCode);
    assert.ok(before, 'smoke write requires an existing test item'); // 测试商品须存在
    // 小幅可逆改动：+0.01 元再还原回原值。
    const bumped = Math.round((before!.price + 0.01) * 100) / 100;
    const afterWrite = await adapter.setPrice(itemCode, bumped);
    console.error('[smoke-write] bumped:', JSON.stringify(afterWrite));
    assert.equal(afterWrite.price, bumped);
    // 即时还原回 before.price（绝对设值），验证可逆。
    const restored = await adapter.setPrice(itemCode, before!.price);
    assert.equal(restored.price, before!.price);
    console.error('[smoke-write] restored to original price', before!.price);
  },
);
