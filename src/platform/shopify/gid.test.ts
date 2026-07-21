import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  toGid,
  fromGid,
  priceVars,
  stockVars,
  extractVariantRef,
  extractVariants,
  parseQualifiedId,
  resolveWriteRef,
  resolveRawWriteRef,
  listVars,
  LIST_QUERY,
  PRODUCT_QUERY,
  STOCK_MUTATION,
  LOCATIONS_QUERY,
  draftToProductSetInput,
  extractDefaultLocationId,
} from './gid.js';
import type { Variant, ProductDraft } from '../../domain/product.js';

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

test('stockVars：绝对设值，name=available，绑 inventoryItem + location + changeFromQuantity + idempotencyKey（真实协议核对，见 platform_api_reference.md）', () => {
  const v = stockVars('300', '400', 42, 10, 'test-idem-key-1') as any;
  assert.equal(v.input.name, 'available');
  // 注意：input 上不应带 ignoreCompareQuantity——真实 introspection 核对过该字段在此版本
  // InventorySetQuantitiesInput 上不存在（Field is not defined），只依赖真实 changeFromQuantity。
  assert.equal(v.input.ignoreCompareQuantity, undefined);
  assert.deepEqual(v.input.quantities, [
    {
      inventoryItemId: 'gid://shopify/InventoryItem/300',
      locationId: 'gid://shopify/Location/400',
      quantity: 42,
      changeFromQuantity: 10, // 真实 mutation 强制要求字段（缺失 → INVALID_FIELD_ARGUMENTS）
    },
  ]);
  assert.equal(v.idempotencyKey, 'test-idem-key-1'); // @idempotent(key:) 指令绑的变量（真实 mutation 强制要求）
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

test('listVars：first + after 对拍；after 缺省 / null → null（首页）', () => {
  assert.deepEqual(listVars(50, null), { first: 50, after: null, variantsFirst: 1, levelsFirst: 1 });
  assert.deepEqual(listVars(50, 'cursor-abc'), {
    first: 50,
    after: 'cursor-abc',
    variantsFirst: 1,
    levelsFirst: 1,
  });
  // v0.3.1：variant / location 页大小可注入。
  assert.deepEqual(listVars(50, null, 10, 5), {
    first: 50,
    after: null,
    variantsFirst: 10,
    levelsFirst: 5,
  });
});

test('LIST_QUERY：含游标分页参数 + pageInfo + nodes（字段对齐单商品 query）', () => {
  // 协议形态事实（§1.1）：products 连接用 nodes、游标参数 first/after、pageInfo{hasNextPage,endCursor}。
  assert.match(LIST_QUERY, /products\(first:\s*\$first,\s*after:\s*\$after\)/);
  assert.match(LIST_QUERY, /pageInfo\s*\{\s*hasNextPage\s+endCursor\s*\}/);
  assert.match(LIST_QUERY, /nodes\s*\{/);
  // v0.3.1 加厚：variant / location 页大小参数化 + sku 字段。
  assert.match(LIST_QUERY, /variants\(first:\s*\$variantsFirst\)/);
  assert.match(LIST_QUERY, /inventoryLevels\(first:\s*\$levelsFirst\)/);
  assert.match(LIST_QUERY, /sku/);
  assert.match(LIST_QUERY, /price/);
  assert.match(LIST_QUERY, /quantities\(names:\s*\["available"\]\)/);
});

/**
 * v0.3.1 加厚纯函数对拍：限定 id 解析 / 写目标定位 / 多 variant·location 解析。
 * 确定性，无网络，可穷举（§4.2 / §4.4 / V-08）。
 */

test('parseQualifiedId：裸 id → 仅 productId（向后兼容）', () => {
  assert.deepEqual(parseQualifiedId('SKU123'), { productId: 'SKU123' });
});

test('parseQualifiedId：variant 限定', () => {
  assert.deepEqual(parseQualifiedId('SKU123::variant=V9'), { productId: 'SKU123', variantId: 'V9' });
});

test('parseQualifiedId：variant + location 限定', () => {
  assert.deepEqual(parseQualifiedId('SKU123::variant=V9@location=L3'), {
    productId: 'SKU123',
    variantId: 'V9',
    locationId: 'L3',
  });
});

test('parseQualifiedId：GID 原样幂等（不拆 ::）', () => {
  assert.deepEqual(parseQualifiedId('gid://shopify/Product/1'), {
    productId: 'gid://shopify/Product/1',
  });
});

test('parseQualifiedId：非法形态保守只取 product 段（fail-safe）', () => {
  // 无 = 的段落不产生 variant/location，只保留 productId（绝不杜撰目标）。
  assert.deepEqual(parseQualifiedId('SKU123::garbage'), { productId: 'SKU123' });
  // product 段含 :: 但 rest 无合法 k=v → 仍只取 product。
  assert.deepEqual(parseQualifiedId('SKU123::variant='), { productId: 'SKU123' });
});

const VS: Variant[] = [
  { id: 'V1', sku: 'SKU-A', price: 10, locations: [{ locationId: 'L1', available: 5 }, { locationId: 'L2', available: 3 }] },
  { id: 'V2', sku: 'SKU-B', price: 20, locations: [{ locationId: 'L1', available: 8 }] },
];

test('resolveWriteRef：裸 id → 默认首个 variant / location', () => {
  const { variant, location } = resolveWriteRef(VS, { productId: 'P' });
  assert.equal(variant?.id, 'V1');
  assert.equal(location?.locationId, 'L1');
});

test('resolveWriteRef：指定 variant（by id）+ location', () => {
  const { variant, location } = resolveWriteRef(VS, { productId: 'P', variantId: 'V2', locationId: 'L1' });
  assert.equal(variant?.id, 'V2');
  assert.equal(location?.locationId, 'L1');
});

test('resolveWriteRef：variant 可经 sku 寻址', () => {
  const { variant } = resolveWriteRef(VS, { productId: 'P', variantId: 'SKU-B' });
  assert.equal(variant?.id, 'V2');
});

test('resolveWriteRef：找不到 variant / location → undefined（不退默认，不变量 2）', () => {
  assert.equal(resolveWriteRef(VS, { productId: 'P', variantId: 'NOPE' }).variant, undefined);
  const r = resolveWriteRef(VS, { productId: 'P', variantId: 'V2', locationId: 'L9' });
  assert.equal(r.variant?.id, 'V2');
  assert.equal(r.location, undefined);
});

function rawProduct() {
  return {
    id: 'gid://shopify/Product/1',
    title: 'T-Shirt',
    variants: {
      nodes: [
        {
          id: 'gid://shopify/ProductVariant/11',
          sku: 'SKU-A',
          price: '10.00',
          inventoryItem: {
            id: 'gid://shopify/InventoryItem/21',
            inventoryLevels: {
              nodes: [
                { location: { id: 'gid://shopify/Location/31', name: 'Main' }, quantities: [{ name: 'available', quantity: 5 }] },
                { location: { id: 'gid://shopify/Location/32', name: 'Warehouse' }, quantities: [{ name: 'available', quantity: 3 }] },
              ],
            },
          },
        },
        {
          id: 'gid://shopify/ProductVariant/12',
          sku: 'SKU-B',
          price: '20.00',
          inventoryItem: {
            id: 'gid://shopify/InventoryItem/22',
            inventoryLevels: { nodes: [{ location: { id: 'gid://shopify/Location/31' }, quantities: [{ name: 'available', quantity: 8 }] }] },
          },
        },
      ],
    },
  };
}

test('extractVariants：解析多 variant / 多 location（朴素 id，平台无关领域语义）', () => {
  const vs = extractVariants(rawProduct());
  assert.equal(vs.length, 2);
  assert.deepEqual(vs[0], {
    id: '11',
    sku: 'SKU-A',
    price: 10,
    locations: [
      { locationId: '31', locationName: 'Main', available: 5 },
      { locationId: '32', locationName: 'Warehouse', available: 3 },
    ],
  });
  assert.equal(vs[1].id, '12');
  assert.equal(vs[1].locations.length, 1);
});

test('extractVariants：缺字段安全降级（缺 variants → []，缺 sku → undefined，缺价 → 0）', () => {
  assert.deepEqual(extractVariants(null), []);
  assert.deepEqual(extractVariants({ variants: { nodes: [] } }), []);
  const vs = extractVariants({ variants: { nodes: [{ id: 'gid://shopify/ProductVariant/9' }] } });
  assert.equal(vs.length, 1);
  assert.equal(vs[0].sku, undefined);
  assert.equal(vs[0].price, 0);
  assert.deepEqual(vs[0].locations, []);
});

test('resolveRawWriteRef：裸 id → 首个 variant + 首个 location 的 GID', () => {
  const ref = resolveRawWriteRef(rawProduct(), { productId: '1' });
  assert.equal(ref.variantId, 'gid://shopify/ProductVariant/11');
  assert.equal(ref.inventoryItemId, 'gid://shopify/InventoryItem/21');
  assert.equal(ref.locationId, 'gid://shopify/Location/31');
});

test('resolveRawWriteRef：限定 variant（by sku）+ location', () => {
  const ref = resolveRawWriteRef(rawProduct(), { productId: '1', variantId: 'SKU-B', locationId: '31' });
  assert.equal(ref.variantId, 'gid://shopify/ProductVariant/12');
  assert.equal(ref.inventoryItemId, 'gid://shopify/InventoryItem/22');
  assert.equal(ref.locationId, 'gid://shopify/Location/31');
});

test('resolveRawWriteRef：指定 location 找不到 → locationId undefined（上层抛错，不变量 2）', () => {
  const ref = resolveRawWriteRef(rawProduct(), { productId: '1', variantId: '11', locationId: 'L999' });
  assert.equal(ref.variantId, 'gid://shopify/ProductVariant/11');
  assert.equal(ref.locationId, undefined);
});

test('resolveRawWriteRef：指定 variant 找不到 → 空 ref（不退默认）', () => {
  assert.deepEqual(resolveRawWriteRef(rawProduct(), { productId: '1', variantId: 'NOPE' }), {});
});

test('resolveRawWriteRef：currentAvailable 从目标 location 的 available 数量解出（真实协议核对新增，changeFromQuantity 须要）', () => {
  const ref = resolveRawWriteRef(rawProduct(), { productId: '1' });
  assert.equal(ref.currentAvailable, 5); // rawProduct() 首个 variant 首个 location 的 available:5
});

test('resolveRawWriteRef：指定 location → currentAvailable 取该 location 的值（不是默认首个）', () => {
  const ref = resolveRawWriteRef(rawProduct(), { productId: '1', variantId: '11', locationId: '32' });
  assert.equal(ref.currentAvailable, 3); // Warehouse location 的 available:3
});

test('resolveRawWriteRef：找不到 location → currentAvailable 安全降级 undefined（不杜撰，NF-2.4）', () => {
  const ref = resolveRawWriteRef(rawProduct(), { productId: '1', variantId: '11', locationId: 'L999' });
  assert.equal(ref.currentAvailable, undefined);
});

test('PRODUCT_QUERY：含 sku + 参数化 variant / location 页大小', () => {
  assert.match(PRODUCT_QUERY, /variants\(first:\s*\$variantsFirst\)/);
  assert.match(PRODUCT_QUERY, /inventoryLevels\(first:\s*\$levelsFirst\)/);
  assert.match(PRODUCT_QUERY, /sku/);
});

test('STOCK_MUTATION：含 @idempotent(key:) 指令 + $idempotencyKey 变量（真实协议强制要求，见 platform_api_reference.md）', () => {
  assert.match(STOCK_MUTATION, /\$idempotencyKey:\s*String!/);
  assert.match(STOCK_MUTATION, /@idempotent\(key:\s*\$idempotencyKey\)/);
});

/**
 * v0.5.2 补（多 variant create 阻塞 bug 修）：draftToProductSetInput 多 variant 翻译对拍。
 * 覆盖真实阻塞场景——2 个 variant、1 个区分轴（Color）——确认 productOptions.values 与
 * 每个 variant 的 optionValues 都被正确翻译（此前二者均是缺口：values 硬编码 'Default'，
 * variant 完全不带 optionValues，导致真实 Shopify 拒绝："Invalid GraphQL request"）。
 */

function multiVariantDraft(): ProductDraft {
  return {
    title: 'Two Color Tee',
    options: ['Color'],
    variants: [
      { sku: 'TEE-RED', price: 19.99, optionValues: [{ optionName: 'Color', value: 'Red' }] },
      { sku: 'TEE-BLUE', price: 19.99, optionValues: [{ optionName: 'Color', value: 'Blue' }] },
    ],
  };
}

test('draftToProductSetInput：多 variant → productOptions.values 取真实用到的取值集合（不是硬编码 Default）', () => {
  const input = draftToProductSetInput(multiVariantDraft()) as any;
  assert.deepEqual(input.productOptions, [{ name: 'Color', values: [{ name: 'Red' }, { name: 'Blue' }] }]);
});

test('draftToProductSetInput：多 variant → 每个 variant 都带 optionValues[{optionName,name}]（Shopify 必填字段，此前完全缺失是阻塞根因）', () => {
  const input = draftToProductSetInput(multiVariantDraft()) as any;
  assert.equal(input.variants.length, 2);
  assert.deepEqual(input.variants[0].optionValues, [{ optionName: 'Color', name: 'Red' }]);
  assert.deepEqual(input.variants[1].optionValues, [{ optionName: 'Color', name: 'Blue' }]);
});

test('draftToProductSetInput：无自定义选项的单 variant → 退回 Shopify 隐式默认选项 Title=Default Title，且 variant 必带 optionValues（v0.5.3 修复 INVALID_VARIABLE 根因）', () => {
  // 真实根因：ProductVariantSetInput.optionValues 是 [VariantOptionValueInput!]!（每个 variant 必带非空）。
  // v0.5.2 只在 >1 variant 时生成 optionValues，单 variant 漏发 → 平台类型层直接拒 INVALID_VARIABLE，
  // 早于任何业务校验（这正是 v0.5.1「单 variant 已验证」实为只过 mock、从未真跑通 Shopify 的原因）。
  const input = draftToProductSetInput({
    title: 'Single',
    variants: [{ sku: 'X', price: 9.99 }],
  }) as any;
  // 无自定义选项 → 退回隐式默认选项轴 Title，取值 Default Title。
  assert.deepEqual(input.productOptions, [{ name: 'Title', values: [{ name: 'Default Title' }] }]);
  // variant 必带 optionValues，对默认选项轴填 Default Title（绝不再缺失）。
  assert.deepEqual(input.variants[0].optionValues, [{ optionName: 'Title', name: 'Default Title' }]);
});

test('draftToProductSetInput：声明了自定义选项但单 variant 未给取值 → productOptions 与 variant.optionValues 都退回 Default Title 占位且一致', () => {
  const input = draftToProductSetInput({
    title: 'Single',
    options: ['Color'],
    variants: [{ sku: 'X', price: 9.99 }],
  }) as any;
  assert.deepEqual(input.productOptions, [{ name: 'Color', values: [{ name: 'Default Title' }] }]);
  assert.deepEqual(input.variants[0].optionValues, [{ optionName: 'Color', name: 'Default Title' }]);
});

/**
 * v0.5.3（修复创建阻塞 bug）：location 解析 + inventory location 兜底翻译对拍。
 * 真实根因——LLM 无从得知店铺真实 location id（曾杜撰 "MAIN" → INVALID_VARIABLE 整体拒绝）；
 * 修复后 locationId 缺省由适配器解析的默认 location 填入（原则 2：平台 GID 不让 LLM 杜撰）。
 */

test('LOCATIONS_QUERY：查 locations 连接 nodes（含 isPrimary / isActive 用于择优）', () => {
  assert.match(LOCATIONS_QUERY, /locations\(first:\s*20,\s*includeInactive:\s*false\)/);
  assert.match(LOCATIONS_QUERY, /nodes\s*\{\s*id\s+name\s+isActive\s+isPrimary\s*\}/);
});

test('extractDefaultLocationId：优先取 isPrimary + isActive 的 location', () => {
  const conn = {
    nodes: [
      { id: 'gid://shopify/Location/10', name: 'WH', isActive: true, isPrimary: false },
      { id: 'gid://shopify/Location/11', name: 'Main', isActive: true, isPrimary: true },
    ],
  };
  assert.equal(extractDefaultLocationId(conn), 'gid://shopify/Location/11');
});

test('extractDefaultLocationId：无 isPrimary → 退首个 isActive', () => {
  const conn = {
    nodes: [
      { id: 'gid://shopify/Location/10', name: 'Inactive', isActive: false, isPrimary: false },
      { id: 'gid://shopify/Location/11', name: 'Active', isActive: true, isPrimary: false },
    ],
  };
  assert.equal(extractDefaultLocationId(conn), 'gid://shopify/Location/11');
});

test('extractDefaultLocationId：全非 active → 退首个（不杜撰）', () => {
  const conn = { nodes: [{ id: 'gid://shopify/Location/10', isActive: false, isPrimary: false }] };
  assert.equal(extractDefaultLocationId(conn), 'gid://shopify/Location/10');
});

test('extractDefaultLocationId：空 / 缺字段 / 无 id → undefined（安全降级，NF-2.4）', () => {
  assert.equal(extractDefaultLocationId(undefined), undefined);
  assert.equal(extractDefaultLocationId(null), undefined);
  assert.equal(extractDefaultLocationId({ nodes: [] }), undefined);
  assert.equal(extractDefaultLocationId({ nodes: [{ name: 'no id' }] }), undefined);
});

test('draftToProductSetInput：inventory 缺 locationId → 用传入的默认 location（不再让上层杜撰）', () => {
  const input = draftToProductSetInput(
    { title: 'P', variants: [{ sku: 'S', price: 9.99, inventory: [{ quantity: 100 }] }] },
    '31', // 适配器解析出的默认 location 朴素 id
  ) as any;
  assert.deepEqual(input.variants[0].inventoryQuantities, [
    { locationId: 'gid://shopify/Location/31', name: 'available', quantity: 100 },
  ]);
});

test('draftToProductSetInput：inventory 显式带 locationId → 用显式值，不覆盖为默认', () => {
  const input = draftToProductSetInput(
    { title: 'P', variants: [{ sku: 'S', price: 9.99, inventory: [{ locationId: '99', quantity: 5 }] }] },
    '31',
  ) as any;
  assert.deepEqual(input.variants[0].inventoryQuantities, [
    { locationId: 'gid://shopify/Location/99', name: 'available', quantity: 5 },
  ]);
});

test('draftToProductSetInput：inventory 缺 locationId 且无默认可用 → 跳过该项（绝不发非法 location）', () => {
  const input = draftToProductSetInput(
    { title: 'P', variants: [{ sku: 'S', price: 9.99, inventory: [{ quantity: 100 }] }] },
    undefined, // 连默认都解析不到
  ) as any;
  assert.equal(input.variants[0].inventoryQuantities, undefined); // 宁可不预设库存
});
