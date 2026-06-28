import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  toGid,
  fromGid,
  priceVars,
  stockVars,
  extractVariantRef,
} from './gid.js';

/**
 * GID 转换 + variables 翻译纯函数对拍（v0.2.1，§4.5）。确定性，无网络。
 */

test('toGid：朴素 id → gid；已是 gid 原样（幂等）', () => {
  assert.equal(toGid('123', 'Product'), 'gid://shopify/Product/123');
  assert.equal(toGid('456', 'ProductVariant'), 'gid://shopify/ProductVariant/456');
  assert.equal(toGid('gid://shopify/Product/123', 'Product'), 'gid://shopify/Product/123');
});

test('fromGid：gid 取末段；非 gid 原样', () => {
  assert.equal(fromGid('gid://shopify/Product/789'), '789');
  assert.equal(fromGid('789'), '789');
});

test('priceVars：绝对设值，价格转 decimal 字符串', () => {
  const v = priceVars('100', '200', 19.99);
  assert.deepEqual(v, {
    productId: 'gid://shopify/Product/100',
    variants: [{ id: 'gid://shopify/ProductVariant/200', price: '19.99' }],
  });
});

test('stockVars：绝对设值，name=available，绑 inventoryItem + location', () => {
  const v = stockVars('300', '400', 42) as any;
  assert.equal(v.input.name, 'available');
  assert.deepEqual(v.input.quantities, [
    {
      inventoryItemId: 'gid://shopify/InventoryItem/300',
      locationId: 'gid://shopify/Location/400',
      quantity: 42,
    },
  ]);
});

test('extractVariantRef：从 query 结果解析 variant / inventoryItem / location / 当前值', () => {
  const product = {
    id: 'gid://shopify/Product/1',
    title: 'T-Shirt',
    variants: {
      nodes: [
        {
          id: 'gid://shopify/ProductVariant/11',
          price: '12.50',
          inventoryItem: {
            id: 'gid://shopify/InventoryItem/21',
            inventoryLevels: {
              nodes: [
                {
                  location: { id: 'gid://shopify/Location/31' },
                  quantities: [{ name: 'available', quantity: 7 }],
                },
              ],
            },
          },
        },
      ],
    },
  };
  const ref = extractVariantRef(product);
  assert.deepEqual(ref, {
    variantId: 'gid://shopify/ProductVariant/11',
    price: 12.5,
    inventoryItemId: 'gid://shopify/InventoryItem/21',
    locationId: 'gid://shopify/Location/31',
    available: 7,
  });
});

test('extractVariantRef：缺字段安全降级为 undefined（不杜撰，NF-2.4）', () => {
  assert.deepEqual(extractVariantRef(null), {});
  assert.deepEqual(extractVariantRef({ variants: { nodes: [] } }), {});
  const partial = extractVariantRef({
    variants: { nodes: [{ id: 'gid://shopify/ProductVariant/9' }] },
  });
  assert.equal(partial.variantId, 'gid://shopify/ProductVariant/9');
  assert.equal(partial.price, undefined);
  assert.equal(partial.inventoryItemId, undefined);
  assert.equal(partial.locationId, undefined);
  assert.equal(partial.available, undefined);
});
