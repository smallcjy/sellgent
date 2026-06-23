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
