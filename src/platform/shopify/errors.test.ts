import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyTopLevelErrors,
  classifyShopifyRead,
  classifyShopifyWrite,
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

test('classifyShopifyWrite：无 userErrors 也无期望字段 → unknown（绝不乐观当 executed）', () => {
  const body = JSON.stringify({ data: { productVariantsBulkUpdate: { userErrors: [] } } });
  assert.equal(classifyShopifyWrite(200, body).status, 'unknown');
});

test('classifyShopifyWrite：reason 脱敏不含 token（NF-3.1）', () => {
  const body = JSON.stringify({
    errors: [{ message: `auth failed token=${TOKEN}`, extensions: { code: 'ACCESS_DENIED' } }],
  });
  const o = classifyShopifyWrite(200, body) as any;
  assert.ok(!o.reason.includes(TOKEN));
});
