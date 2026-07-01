import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mapStatus,
  ordersQueryString,
  extractOrder,
  fulfillVars,
  ORDERS_QUERY,
  ORDER_QUERY,
  FULFILLMENT_MUTATION,
} from './orderGid.js';

/**
 * 订单翻译纯函数对拍（v0.3.2，§4.2）。确定性，无网络，LLM 不碰。
 */

/* ── mapStatus：10 个平台枚举穷举 + 取消优先 → 5 抽象态 ── */

test('mapStatus：已知履约态精确映射', () => {
  assert.equal(mapStatus('FULFILLED', null), 'fulfilled');
  assert.equal(mapStatus('PARTIALLY_FULFILLED', null), 'partial');
  assert.equal(mapStatus('ON_HOLD', null), 'on_hold');
  assert.equal(mapStatus('UNFULFILLED', null), 'unfulfilled');
});

test('mapStatus：未知 / 已弃用 / 进行中枚举保守落 unfulfilled（NF-2.4）', () => {
  // 10 个 Shopify 枚举里未精确映射的一律保守。
  for (const s of [
    'UNFULFILLED',
    'IN_PROGRESS',
    'SCHEDULED',
    'REQUEST_DECLINED',
    'OPEN',
    'PENDING_FULFILLMENT',
    'RESTOCKED',
    'SOME_FUTURE_ENUM',
    '',
  ]) {
    assert.equal(mapStatus(s, null), 'unfulfilled', `expected ${s} → unfulfilled`);
  }
});

test('mapStatus：cancelledAt 优先，压过一切履约态', () => {
  assert.equal(mapStatus('FULFILLED', '2026-06-30T00:00:00Z'), 'cancelled');
  assert.equal(mapStatus('UNFULFILLED', '2026-06-30T00:00:00Z'), 'cancelled');
  assert.equal(mapStatus('ON_HOLD', '2026-06-30T00:00:00Z'), 'cancelled');
});

test('mapStatus：FulfillmentOrderStatus 单元级（CLOSED→fulfilled / CANCELLED→cancelled）', () => {
  assert.equal(mapStatus('CLOSED', null), 'fulfilled');
  assert.equal(mapStatus('CANCELLED', null), 'cancelled');
});

/* ── ordersQueryString：状态 / 时间过滤（小写 token，与枚举常量不同） ── */

test('ordersQueryString：status-only → 小写 fulfillment_status token', () => {
  assert.equal(ordersQueryString({ status: 'unfulfilled' }), 'fulfillment_status:unshipped');
  assert.equal(ordersQueryString({ status: 'fulfilled' }), 'fulfillment_status:shipped');
  assert.equal(ordersQueryString({ status: 'partial' }), 'fulfillment_status:partial');
});

test('ordersQueryString：since-only → created_at:>=', () => {
  assert.equal(ordersQueryString({ since: '2026-06-01' }), 'created_at:>=2026-06-01');
});

test('ordersQueryString：status + since 空格连接（AND）', () => {
  assert.equal(
    ordersQueryString({ status: 'fulfilled', since: '2026-06-01' }),
    'fulfillment_status:shipped created_at:>=2026-06-01',
  );
});

test('ordersQueryString：无条件 → undefined（拉全量）', () => {
  assert.equal(ordersQueryString({}), undefined);
  // on_hold / cancelled 无对应 fulfillment_status token → 不下推。
  assert.equal(ordersQueryString({ status: 'on_hold' }), undefined);
  assert.equal(ordersQueryString({ status: 'cancelled' }), undefined);
});

/* ── extractOrder：完整节点解析 + 稀疏节点安全降级 ── */

function fullNode() {
  return {
    id: 'gid://shopify/Order/1001',
    name: '#1001',
    createdAt: '2026-06-20T10:00:00Z',
    displayFulfillmentStatus: 'PARTIALLY_FULFILLED',
    cancelledAt: null,
    totalPriceSet: { shopMoney: { amount: '129.90', currencyCode: 'USD' } },
    lineItems: {
      nodes: [
        { id: 'gid://shopify/LineItem/11', title: 'T-Shirt', quantity: 2, sku: 'SKU-A' },
        { id: 'gid://shopify/LineItem/12', title: 'Cap', quantity: 1, sku: 'SKU-B' },
      ],
    },
    fulfillmentOrders: {
      nodes: [
        { id: 'gid://shopify/FulfillmentOrder/21', status: 'OPEN' },
        { id: 'gid://shopify/FulfillmentOrder/22', status: 'CLOSED' },
      ],
    },
  };
}

test('extractOrder：完整节点 → 领域 Order（裸 id / Money / 行项 / 履约单元）', () => {
  const o = extractOrder(fullNode());
  assert.equal(o.id, '1001'); // 裸 id，不暴露 GID
  assert.equal(o.name, '#1001');
  assert.equal(o.createdAt, '2026-06-20T10:00:00Z');
  assert.equal(o.status, 'partial');
  assert.deepEqual(o.total, { amount: '129.90', currency: 'USD' });
  assert.deepEqual(o.lineItems, [
    { id: '11', title: 'T-Shirt', quantity: 2, sku: 'SKU-A' },
    { id: '12', title: 'Cap', quantity: 1, sku: 'SKU-B' },
  ]);
  assert.deepEqual(o.fulfillmentUnits, [
    { id: '21', status: 'unfulfilled' }, // OPEN → 保守 unfulfilled
    { id: '22', status: 'fulfilled' }, // CLOSED → fulfilled
  ]);
});

test('extractOrder：cancelledAt 使整单落 cancelled', () => {
  const node = { ...fullNode(), cancelledAt: '2026-06-25T00:00:00Z' };
  assert.equal(extractOrder(node).status, 'cancelled');
});

test('extractOrder：缺 sku 降级 undefined（NF-2.4）', () => {
  const node = {
    ...fullNode(),
    lineItems: { nodes: [{ id: 'gid://shopify/LineItem/11', title: 'T-Shirt', quantity: 2 }] },
  };
  const o = extractOrder(node);
  assert.equal(o.lineItems[0].sku, undefined);
});

test('extractOrder：稀疏节点安全降级，不抛错', () => {
  const o = extractOrder({ id: 'gid://shopify/Order/9', name: '#9' });
  assert.equal(o.id, '9');
  assert.equal(o.name, '#9');
  assert.equal(o.status, 'unfulfilled'); // 缺状态 → 保守
  assert.equal(o.createdAt, '');
  assert.deepEqual(o.total, { amount: '', currency: '' });
  assert.deepEqual(o.lineItems, []);
  assert.equal(o.fulfillmentUnits, undefined); // 缺 fulfillmentOrders → undefined
});

test('extractOrder：空 / null 节点不抛错', () => {
  assert.doesNotThrow(() => extractOrder(null));
  assert.doesNotThrow(() => extractOrder(undefined));
  assert.doesNotThrow(() => extractOrder({}));
  const o = extractOrder({});
  assert.equal(o.id, '');
  assert.deepEqual(o.lineItems, []);
});

test('extractOrder：无 id 行项 / 履约单元被跳过（不杜撰）', () => {
  const node = {
    ...fullNode(),
    lineItems: { nodes: [{ title: 'no id' }, { id: 'gid://shopify/LineItem/11', title: 'ok', quantity: 1 }] },
    fulfillmentOrders: { nodes: [{ status: 'OPEN' }, { id: 'gid://shopify/FulfillmentOrder/21', status: 'OPEN' }] },
  };
  const o = extractOrder(node);
  assert.equal(o.lineItems.length, 1);
  assert.equal(o.lineItems[0].id, '11');
  assert.equal(o.fulfillmentUnits?.length, 1);
  assert.equal(o.fulfillmentUnits?.[0].id, '21');
});

/* ── fulfillVars：GID 包裹形态 ── */

test('fulfillVars：整单元履约（省略行项）+ FulfillmentOrder GID 包裹', () => {
  assert.deepEqual(fulfillVars('21'), {
    fulfillment: {
      lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: 'gid://shopify/FulfillmentOrder/21' }],
    },
  });
  // 已是 GID 则幂等。
  const v = fulfillVars('gid://shopify/FulfillmentOrder/99') as any;
  assert.equal(
    v.fulfillment.lineItemsByFulfillmentOrder[0].fulfillmentOrderId,
    'gid://shopify/FulfillmentOrder/99',
  );
});

/* ── query / mutation 文档形态（协议事实，§4.2 已核） ── */

test('ORDERS_QUERY：orders 连接 + 游标分页 + $query 过滤 + sortKey + pageInfo', () => {
  assert.match(ORDERS_QUERY, /orders\(first:\$first,\s*after:\$after,\s*query:\$query,\s*sortKey:\$sortKey\)/);
  assert.match(ORDERS_QUERY, /displayFulfillmentStatus/);
  assert.match(ORDERS_QUERY, /cancelledAt/);
  assert.match(ORDERS_QUERY, /totalPriceSet\{\s*shopMoney\{\s*amount\s+currencyCode\s*\}\s*\}/);
  assert.match(ORDERS_QUERY, /fulfillmentOrders\(first:10\)/);
  assert.match(ORDERS_QUERY, /pageInfo\{\s*hasNextPage\s+endCursor\s*\}/);
});

test('ORDER_QUERY：单订单 by id，节点字段对齐列表', () => {
  assert.match(ORDER_QUERY, /order\(id:\$id\)/);
  assert.match(ORDER_QUERY, /displayFulfillmentStatus/);
  assert.match(ORDER_QUERY, /lineItems\(first:50\)/);
});

test('FULFILLMENT_MUTATION：fulfillmentCreate（非弃用 V2）+ userErrors', () => {
  assert.match(FULFILLMENT_MUTATION, /fulfillmentCreate\(fulfillment:\$fulfillment\)/);
  assert.doesNotMatch(FULFILLMENT_MUTATION, /fulfillmentCreateV2/);
  assert.match(FULFILLMENT_MUTATION, /userErrors\{\s*field\s+message\s*\}/);
});
