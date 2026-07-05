import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyTopLevelErrors,
  classifyShopifyRead,
  classifyShopifyWrite,
  classifyShopifyReadList,
  PartialFetchError,
} from './errors.js';

/**
 * Shopify 双层错误 → 五分类 + 三态测（v0.2.1，验收 13 / 14 / 15 / 16）。
 * 覆盖：顶层 鉴权 / THROTTLED / 语法、mutation userErrors、响应畸形、5xx 各归正确分类 / 三态；
 * 断言脱敏 message 不含 token。
 */

const TOKEN = 'shpat_super_secret_token';

test('classifyTopLevelErrors：THROTTLED → rate_limited', () => {
  const c = classifyTopLevelErrors([{ message: 'Throttled', extensions: { code: 'THROTTLED' } }]);
  assert.equal(c.kind, 'rate_limited');
});

test('classifyTopLevelErrors：鉴权 → auth（不回显 token）', () => {
  const c = classifyTopLevelErrors([{ message: `access denied for ${TOKEN}` }]);
  assert.equal(c.kind, 'auth');
  assert.ok(!c.message.includes(TOKEN)); // 固定脱敏文案，绝不回显 token
});

test('classifyTopLevelErrors：语法 / 字段错 → invalid_request', () => {
  const c = classifyTopLevelErrors([{ message: "Field 'foo' doesn't exist on type 'Product'" }]);
  assert.equal(c.kind, 'invalid_request');
});

test('classifyTopLevelErrors：无法识别 → unknown', () => {
  const c = classifyTopLevelErrors([{ message: 'weird thing happened' }]);
  assert.equal(c.kind, 'unknown');
});

// ── v0.3.0：长尾错误码完整归类（§4.3 / 验收 V-18，枚举已用 api-doc-browser 核对官方文档）──

test('classifyTopLevelErrors：INTERNAL_SERVER_ERROR → retryable（§1.1 本版补）', () => {
  const c = classifyTopLevelErrors([{ message: 'oops', extensions: { code: 'INTERNAL_SERVER_ERROR' } }]);
  assert.equal(c.kind, 'retryable');
});

test('classifyTopLevelErrors：MAX_COST_EXCEEDED → invalid_request（重试无意义，§1.1）', () => {
  const c = classifyTopLevelErrors([{ message: 'too big', extensions: { code: 'MAX_COST_EXCEEDED' } }]);
  assert.equal(c.kind, 'invalid_request');
});

test('classifyTopLevelErrors：SHOP_INACTIVE → auth（账户级停用，§1.1）', () => {
  const c = classifyTopLevelErrors([{ message: 'shop inactive', extensions: { code: 'SHOP_INACTIVE' } }]);
  assert.equal(c.kind, 'auth');
});

test('classifyTopLevelErrors：未知 extensions.code → unknown + 透出脱敏 code（NF-3.2 / 验收 V-18）', () => {
  const c = classifyTopLevelErrors([{ message: 'm', extensions: { code: 'WHATEVER_NEW_CODE' } }]);
  assert.equal(c.kind, 'unknown');
  assert.match(c.message, /WHATEVER_NEW_CODE/); // 脱敏后透出原始 code 供 trace
});

test('classifyTopLevelErrors：未知 code 含非枚举字符 → 脱敏只留字母 / 下划线 + 截断（NF-4.1）', () => {
  const c = classifyTopLevelErrors([
    { message: 'm', extensions: { code: 'EVIL_CODE<script>alert(1)</script> https://x?t=abc' } },
  ]);
  assert.equal(c.kind, 'unknown');
  assert.ok(!/[<>/:?=. ]/.test(c.message.replace('Unrecognized Shopify error code: ', ''))); // 非字母 / 下划线被剥离
  assert.match(c.message, /EVIL_CODEscriptalert/); // 字母 / 下划线保留、其余剥离
});

test('classifyTopLevelErrors：超长未知 code → 截断 64 字符（防夹带）', () => {
  const longCode = 'A'.repeat(200);
  const c = classifyTopLevelErrors([{ message: 'm', extensions: { code: longCode } }]);
  const codePart = c.message.replace('Unrecognized Shopify error code: ', '');
  assert.equal(codePart.length, 64);
});

test('classifyTopLevelErrors：ACCESS_DENIED 仍归 auth（§1.1：非 UNAUTHORIZED）', () => {
  const c = classifyTopLevelErrors([{ extensions: { code: 'ACCESS_DENIED' } }]);
  assert.equal(c.kind, 'auth');
});

test('classifyShopifyRead：成功 → 返回 product', () => {
  const body = JSON.stringify({ data: { product: { id: 'gid://shopify/Product/1', title: 'T' } } });
  const { product } = classifyShopifyRead(200, body);
  assert.deepEqual(product, { id: 'gid://shopify/Product/1', title: 'T' });
});

test('classifyShopifyRead：空 product → null（安全态）', () => {
  assert.equal(classifyShopifyRead(200, JSON.stringify({ data: { product: null } })).product, null);
});

test('classifyShopifyRead：畸形 body → null（安全态，不抛）', () => {
  assert.equal(classifyShopifyRead(200, 'not json').product, null);
});

test('classifyShopifyRead：5xx → 抛可重试错误（供退避）', () => {
  assert.throws(() => classifyShopifyRead(503, ''));
});

test('classifyShopifyRead：顶层鉴权错 → 抛（立即失败）', () => {
  const body = JSON.stringify({ errors: [{ message: 'access denied', extensions: { code: 'ACCESS_DENIED' } }] });
  assert.throws(() => classifyShopifyRead(200, body));
});

test('classifyShopifyWrite：mutation 成功（userErrors 空 + 期望字段）→ executed', () => {
  const body = JSON.stringify({
    data: { productVariantsBulkUpdate: { productVariants: [{ id: 'x', price: '9.99' }], userErrors: [] } },
  });
  assert.deepEqual(classifyShopifyWrite(200, body), { status: 'executed' });
});

test('classifyShopifyWrite：userErrors 非空 → failed（业务拒绝，NF-2.3）', () => {
  const body = JSON.stringify({
    data: {
      productVariantsBulkUpdate: {
        productVariants: [],
        userErrors: [{ field: ['price'], message: 'Price must be positive' }],
      },
    },
  });
  const o = classifyShopifyWrite(200, body);
  assert.equal(o.status, 'failed');
  assert.ok((o as any).reason.includes('Price must be positive'));
});

test('classifyShopifyWrite：写命中 THROTTLED → failed（不重试，§2.4）', () => {
  const body = JSON.stringify({ errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }] });
  const o = classifyShopifyWrite(200, body);
  assert.equal(o.status, 'failed'); // 写绝不当 retryable
});

test('classifyShopifyWrite：写命中顶层鉴权错 → failed', () => {
  const body = JSON.stringify({ errors: [{ message: 'access denied', extensions: { code: 'ACCESS_DENIED' } }] });
  assert.equal(classifyShopifyWrite(200, body).status, 'failed');
});

test('classifyShopifyWrite：5xx → failed（写不重试）', () => {
  assert.equal(classifyShopifyWrite(503, '').status, 'failed');
});

test('classifyShopifyWrite：畸形 body → unknown（保守暴露，不变量 3）', () => {
  assert.equal(classifyShopifyWrite(200, 'not json').status, 'unknown');
});

test('classifyShopifyWrite：userErrors 空数组但无其他业务字段 → executed（真实无操作写成功态，非猜测）', () => {
  // 真实核对（见 platform_api_reference.md）：inventorySetQuantities 对「目标值=当前值」的
  // 无操作写，成功响应正是 { inventoryAdjustmentGroup: null, userErrors: [] }——payload 里
  // userErrors 键存在（哪怕是空数组）即证明 mutation 解析器已跑完、无业务拒绝，应判 executed。
  // 这条测试原先断言 unknown，是基于「没证据就不乐观」的猜测；现已用真实 dev store 反证。
  const body = JSON.stringify({ data: { productVariantsBulkUpdate: { userErrors: [] } } });
  assert.deepEqual(classifyShopifyWrite(200, body), { status: 'executed' });
});

test('classifyShopifyWrite：mutation payload 连 userErrors 键都没有 → unknown（真正结构异常，绝不乐观）', () => {
  // 与上面那条区分：这里模拟真正的半截/异常响应——mutation 字段存在但连 userErrors 键都没有，
  // 无法判定是否跑过业务校验。hasExpectedField 的兜底分支仍要拦住这种情形（不变量 3 未被这次修复丢弃）。
  const body = JSON.stringify({ data: { someMutation: {} } });
  const o = classifyShopifyWrite(200, body);
  assert.equal(o.status, 'unknown');
});

test('classifyShopifyWrite：reason 脱敏不含 token（NF-3.1）', () => {
  const body = JSON.stringify({
    errors: [{ message: `auth failed token=${TOKEN}`, extensions: { code: 'ACCESS_DENIED' } }],
  });
  const o = classifyShopifyWrite(200, body) as any;
  assert.ok(!o.reason.includes(TOKEN));
});

// ── v0.2.2：列表分页解析 + PartialFetchError ──────────────────────────────

/** 一个含 products.nodes + pageInfo 的列表响应 body。 */
function listBody(opts: { nodes?: unknown[]; hasNextPage?: boolean; endCursor?: string | null } = {}): string {
  return JSON.stringify({
    data: {
      products: {
        nodes: opts.nodes ?? [{ id: 'gid://shopify/Product/1' }],
        pageInfo: { hasNextPage: opts.hasNextPage ?? false, endCursor: opts.endCursor ?? null },
      },
    },
  });
}

test('classifyShopifyReadList：成功页 → 取 nodes / pageInfo', () => {
  const r = classifyShopifyReadList(200, listBody({ hasNextPage: true, endCursor: 'c1' }));
  assert.equal(r.throttled, false);
  assert.equal(r.nodes.length, 1);
  assert.equal(r.hasNextPage, true);
  assert.equal(r.endCursor, 'c1');
});

test('classifyShopifyReadList：顶层 THROTTLED → throttled=true（不抛）', () => {
  const body = JSON.stringify({ errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }] });
  const r = classifyShopifyReadList(200, body);
  assert.equal(r.throttled, true);
  assert.deepEqual(r.nodes, []);
});

test('classifyShopifyReadList：顶层 auth → 抛分类错误（立即失败不退避）', () => {
  const body = JSON.stringify({ errors: [{ extensions: { code: 'ACCESS_DENIED' } }] });
  assert.throws(() => classifyShopifyReadList(200, body));
});

test('classifyShopifyReadList：5xx → 抛 retryable（adapter 有界重试）', () => {
  assert.throws(() => classifyShopifyReadList(503, ''));
});

test('classifyShopifyReadList：畸形 body → 抛（拉取失败,不再伪装空店）', () => {
  assert.throws(() => classifyShopifyReadList(200, '{not json'));
});

test('classifyShopifyReadList：缺 pageInfo → hasNextPage=false（停止，不无限拉）', () => {
  const body = JSON.stringify({ data: { products: { nodes: [{ id: 'x' }] } } });
  const r = classifyShopifyReadList(200, body);
  assert.equal(r.hasNextPage, false);
  assert.equal(r.endCursor, null);
});

test('classifyShopifyReadList：缺 nodes（data.products 无 nodes）→ 抛（无法区分空店/失败,不当空店）', () => {
  const body = JSON.stringify({ data: { products: { pageInfo: { hasNextPage: false } } } });
  assert.throws(() => classifyShopifyReadList(200, body));
});

test('classifyShopifyReadList：data.products 为 null → 抛（半截响应,不当空店）', () => {
  const body = JSON.stringify({ data: { products: null } });
  assert.throws(() => classifyShopifyReadList(200, body));
});

test('classifyShopifyReadList：nodes 为空数组 → 空店（正常返回,不抛）', () => {
  const body = JSON.stringify({ data: { products: { nodes: [], pageInfo: { hasNextPage: false } } } });
  const r = classifyShopifyReadList(200, body);
  assert.deepEqual(r.nodes, []);
  assert.equal(r.hasNextPage, false);
});

test('PartialFetchError：带计数 / 页码脱敏信息，message 不含 cursor', () => {
  const err = new PartialFetchError(42, 3);
  assert.equal(err.fetched, 42);
  assert.equal(err.page, 3);
  assert.equal(err.name, 'PartialFetchError');
  assert.match(err.message, /42/);
  assert.match(err.message, /page 3/);
  assert.ok(!/cursor|gid:\/\//i.test(err.message)); // 绝不带 cursor 原始值（NF-5.1）
});
