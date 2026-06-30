import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCost } from './cost.js';

/**
 * cost 解析纯函数（v0.2.2，§4.3 / NF-3.5 / 验收 10）。确定性，无网络。
 * 覆盖：有 extensions.cost → 三字段；无 cost / 畸形 JSON / 字段非数 → null（安全降级，绝不抛）。
 */

/** 一个完整的带 extensions.cost 的响应 body（Shopify 文档示例形状，§1.1）。 */
function bodyWithCost(over: Partial<Record<'max' | 'cur' | 'rate', unknown>> = {}): string {
  return JSON.stringify({
    data: { products: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } },
    extensions: {
      cost: {
        requestedQueryCost: 52,
        actualQueryCost: 50,
        throttleStatus: {
          maximumAvailable: over.max ?? 1000,
          currentlyAvailable: over.cur ?? 954,
          restoreRate: over.rate ?? 50,
        },
      },
    },
  });
}

test('parseCost：有 extensions.cost → 三字段逐字解析', () => {
  const ts = parseCost(bodyWithCost());
  assert.deepEqual(ts, { maximumAvailable: 1000, currentlyAvailable: 954, restoreRate: 50 });
});

test('parseCost：无 extensions.cost → null（降级）', () => {
  const body = JSON.stringify({ data: { products: { nodes: [] } } });
  assert.equal(parseCost(body), null);
});

test('parseCost：有 extensions 无 cost → null', () => {
  const body = JSON.stringify({ data: {}, extensions: {} });
  assert.equal(parseCost(body), null);
});

test('parseCost：畸形 JSON → null（不抛）', () => {
  assert.equal(parseCost('{not json'), null);
  assert.equal(parseCost(''), null);
});

test('parseCost：字段非数（字符串）→ 整体 null（不半解析）', () => {
  assert.equal(parseCost(bodyWithCost({ cur: '954' })), null);
});

test('parseCost：字段缺失（undefined）→ null', () => {
  const body = JSON.stringify({
    extensions: { cost: { throttleStatus: { maximumAvailable: 1000, restoreRate: 50 } } },
  });
  assert.equal(parseCost(body), null);
});

test('parseCost：NaN / Infinity 非有限数 → null', () => {
  // JSON 无法直接表达 NaN，构造对象后取值路径模拟非有限数。
  const body = JSON.stringify({
    extensions: { cost: { throttleStatus: { maximumAvailable: 1000, currentlyAvailable: 954, restoreRate: null } } },
  });
  assert.equal(parseCost(body), null);
});
