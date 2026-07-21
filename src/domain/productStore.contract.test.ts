import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ProductStore } from './productStore.js';
import { MockProductStore } from '../mock/mockProductStore.js';
import { ShopifyAdapter, type ShopifyAdapterOptions } from '../platform/shopify/adapter.js';
import type { FetchFn } from '../platform/shopify/graphqlClient.js';
import { UnknownWriteError } from '../platform/writeOutcome.js';
import type { Clock } from '../platform/shopify/costThrottle.js';

/**
 * ProductStore 契约测（v0.3.0，§4.6 / 验收 V-10 ~ V-13）—— **@contractFrozen 守护**。
 *
 * 对同一组结构性断言跑两种异构实现：MockProductStore（内存）与 ShopifyAdapter（GraphQL stub）。
 * 两实现同时通过 = 证明契约六维度（方法集 / 参数 / 返回 / 错误语义 / 三态 / 可逆性）无平台渗漏。
 * 任何破坏契约的改动（删方法 / 改签名 / 改错误语义）会让本测对至少一种实现失败。
 *
 * 不连真实网络（stub fetch）；不需要任何凭证（CI 全绿）。
 */

const fakeClock: Clock = { now: () => 0, sleep: async () => {} };

/** 完整 product query 响应（含 variant / inventoryItem / location / 当前值）。 */
function productResponse(opts: { id?: string; price?: string; stock?: number; title?: string } = {}): string {
  return JSON.stringify({
    data: {
      product: {
        id: `gid://shopify/Product/${opts.id ?? '1'}`,
        title: opts.title ?? 'T-Shirt',
        variants: {
          nodes: [
            {
              id: 'gid://shopify/ProductVariant/11',
              price: opts.price ?? '20.00',
              inventoryItem: {
                id: 'gid://shopify/InventoryItem/21',
                inventoryLevels: {
                  nodes: [
                    {
                      location: { id: 'gid://shopify/Location/31' },
                      quantities: [{ name: 'available', quantity: opts.stock ?? 5 }],
                    },
                  ],
                },
              },
            },
          ],
        },
      },
    },
  });
}

const PRICE_OK = JSON.stringify({
  data: { productVariantsBulkUpdate: { productVariants: [{ id: 'x', price: '9.99' }], userErrors: [] } },
});
const STOCK_OK = JSON.stringify({
  data: { inventorySetQuantities: { inventoryAdjustmentGroup: { id: 'g1' }, userErrors: [] } },
});

/**
 * 脚本化 stub fetch：按请求 body 关键字返回对应响应（query / 各 mutation）。
 * priceOverride / stockOverride 让回读 after 反映「写后值」（满足契约「返回更新后 Product」）。
 */
function scriptedFetch(state: { price: string; stock: number; missing?: boolean }): FetchFn {
  return (async (_url: string, init: RequestInit) => {
    const body = String(init.body ?? '');
    if (body.includes('productVariantsBulkUpdate'))
      return { status: 200, text: async () => PRICE_OK } as Response;
    if (body.includes('inventorySetQuantities'))
      return { status: 200, text: async () => STOCK_OK } as Response;
    // query：缺失商品 → product:null。
    if (state.missing)
      return { status: 200, text: async () => JSON.stringify({ data: { product: null } }) } as Response;
    return { status: 200, text: async () => productResponse({ price: state.price, stock: state.stock }) } as Response;
  }) as unknown as FetchFn;
}

function shopifyOpts(fetchFn: FetchFn, over: Partial<ShopifyAdapterOptions> = {}): ShopifyAdapterOptions {
  return {
    shop: 'demo.myshopify.com',
    accessToken: 'shpat_test',
    apiVersion: '2026-04',
    timeoutMs: 1000,
    writeTimeoutMs: 1000,
    retry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 5 },
    fetchFn,
    rateLimit: { estimatedListPageCost: 50, maxReadConcurrency: 3, maxBackoffMs: 100 },
    pagination: { defaultPageSize: 50 },
    clock: fakeClock,
    ...over,
  };
}

/** 造一个 Mock 实现（用临时种子）。 */
async function makeMock(): Promise<ProductStore> {
  const mock = new MockProductStore();
  await mock.load();
  return mock;
}

/** Mock 种子里实际存在的一个 id（data/products.json 第一个）。 */
async function firstMockId(store: ProductStore): Promise<string> {
  const all = await store.list();
  assert.ok(all.length > 0, 'mock 种子应非空');
  return all[0].id;
}

// 维度 1：方法集齐全（结构性——必备方法都是 function，可选方法语义一致）。
for (const name of ['mock', 'shopify'] as const) {
  test(`[${name}] 维度1 方法集：get/list/setPrice/setStock/adjustStock/reset 均存在`, async () => {
    const store: ProductStore =
      name === 'mock' ? await makeMock() : new ShopifyAdapter(shopifyOpts(scriptedFetch({ price: '20.00', stock: 5 })));
    for (const m of ['get', 'list', 'setPrice', 'setStock', 'adjustStock', 'reset'] as const) {
      assert.equal(typeof (store as any)[m], 'function', `${m} 应为方法`);
    }
  });
}

// 维度 2 + 3：get 参数 / 返回类型——存在返回 Product 形状，不存在返回 null（不抛）。
test('[mock] 维度2/3 get：命中返回 Product 形状、未命中返回 null', async () => {
  const store = await makeMock();
  const id = await firstMockId(store);
  const p = await store.get(id);
  assert.ok(p && typeof p.id === 'string' && typeof p.price === 'number' && typeof p.stock === 'number');
  assert.equal(await store.get('___nonexistent___'), null);
});

test('[shopify] 维度2/3 get：命中返回 Product 形状、未命中返回 null', async () => {
  const present = new ShopifyAdapter(shopifyOpts(scriptedFetch({ price: '20.00', stock: 5 })));
  const p = await present.get('1');
  assert.ok(p && typeof p.id === 'string' && typeof p.price === 'number' && typeof p.stock === 'number');
  const absent = new ShopifyAdapter(shopifyOpts(scriptedFetch({ price: '0', stock: 0, missing: true })));
  assert.equal(await absent.get('1'), null);
});

// 维度 4：错误语义——写不存在的商品抛 Error（不静默成功）。
test('[mock] 维度4 错误语义：setPrice 不存在商品 → 抛 Error', async () => {
  const store = await makeMock();
  await assert.rejects(() => store.setPrice('___nope___', 9.99), (e: unknown) => e instanceof Error);
});

test('[shopify] 维度4 错误语义：setPrice 不存在商品 → 抛 Error', async () => {
  const store = new ShopifyAdapter(shopifyOpts(scriptedFetch({ price: '0', stock: 0, missing: true })));
  await assert.rejects(() => store.setPrice('1', 9.99), (e: unknown) => e instanceof Error);
});

// 维度 5：三态——成功写返回更新后 Product（executed 态）。
test('[mock] 维度5 三态：setPrice 成功 → 返回更新后 Product', async () => {
  const store = await makeMock();
  const id = await firstMockId(store);
  const p = await store.setPrice(id, 9.99);
  assert.equal(p.price, 9.99);
});

test('[shopify] 维度5 三态：setPrice 成功 → 返回更新后 Product（回读 after）', async () => {
  // 回读 after 反映写后值：写成功后状态切到 9.99 / 5。
  const state = { price: '20.00', stock: 5 };
  const fetchFn = (async (_url: string, init: RequestInit) => {
    const body = String(init.body ?? '');
    if (body.includes('productVariantsBulkUpdate')) {
      state.price = '9.99'; // 写生效
      return { status: 200, text: async () => PRICE_OK } as Response;
    }
    return { status: 200, text: async () => productResponse({ price: state.price, stock: state.stock }) } as Response;
  }) as unknown as FetchFn;
  const store = new ShopifyAdapter(shopifyOpts(fetchFn));
  const p = await store.setPrice('1', 9.99);
  assert.equal(p.price, 9.99);
});

// 维度 5（unknown 态）：仅 Shopify 有真实 unknown 语义；Mock 无网络故无 unknown（契约允许 optional 行为）。
test('[shopify] 维度5 三态：写超时 → UnknownWriteError（unknown 态）', async () => {
  const fetchFn = (async (_url: string, init: RequestInit) => {
    const body = String(init.body ?? '');
    if (body.includes('productVariantsBulkUpdate')) throw new DOMException('timeout', 'AbortError');
    return { status: 200, text: async () => productResponse() } as Response;
  }) as unknown as FetchFn;
  const store = new ShopifyAdapter(shopifyOpts(fetchFn));
  await assert.rejects(() => store.setPrice('1', 9.99), (e: unknown) => e instanceof UnknownWriteError);
});

// 维度 6：可逆性语义——isReversible 可选；实现了则返回 boolean，未实现等价恒可逆。
for (const name of ['mock', 'shopify'] as const) {
  test(`[${name}] 维度6 可逆性：isReversible 缺省恒可逆 / 实现返回 boolean`, async () => {
    const store: ProductStore =
      name === 'mock' ? await makeMock() : new ShopifyAdapter(shopifyOpts(scriptedFetch({ price: '20.00', stock: 5 })));
    if (store.isReversible) {
      assert.equal(typeof store.isReversible({} as any), 'boolean');
    } else {
      assert.ok(true); // 未实现 = 向后兼容恒可逆（契约允许）
    }
  });
}

// list 契约：签名无平台字段，不传 ids 拉全量、传 ids 过滤——两实现同形。
test('[mock] list：不传 ids 拉全量、传 ids 过滤', async () => {
  const store = await makeMock();
  const all = await store.list();
  assert.ok(Array.isArray(all) && all.length > 0);
  const some = await store.list({ ids: [all[0].id] });
  assert.equal(some.length, 1);
});

test('[shopify] list：不传 ids 游标分页拉全量', async () => {
  const listBody = JSON.stringify({
    data: {
      products: {
        nodes: [{ id: 'gid://shopify/Product/1', title: 'P1', variants: { nodes: [] } }],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    },
  });
  const fetchFn = (async () => ({ status: 200, text: async () => listBody } as Response)) as unknown as FetchFn;
  const store = new ShopifyAdapter(shopifyOpts(fetchFn));
  const all = await store.list();
  assert.ok(Array.isArray(all) && all.length === 1);
  assert.equal(all[0].id, '1'); // 对外契约用朴素 id，不暴露 GID
});

/**
 * v0.3.1 加厚契约断言：get 返回 variants（平台无关领域语义）+ 限定 id 寻址投影 price/stock 到
 * 目标 variant@location（双实现一致，不变量 2 / 5 / V-06 / V-08）。
 */

test('[mock] 加厚：get 返回 variants（平台无关字段）', async () => {
  const store = await makeMock();
  const id = await firstMockId(store);
  const p = await store.get(id);
  assert.ok(Array.isArray(p?.variants) && p!.variants!.length > 0);
  const v = p!.variants![0];
  assert.equal(typeof v.price, 'number');
  assert.ok(Array.isArray(v.locations) && v.locations.length > 0);
  assert.equal(typeof v.locations[0].available, 'number');
});

test('[shopify] 加厚：get 返回 variants（朴素 id，不暴露 GID）', async () => {
  const store = new ShopifyAdapter(shopifyOpts(scriptedFetch({ price: '20.00', stock: 5 })));
  const p = await store.get('1');
  assert.ok(Array.isArray(p?.variants) && p!.variants!.length > 0);
  const v = p!.variants![0];
  assert.ok(!v.id.startsWith('gid://'), 'variant id 应为朴素 id');
  assert.ok(!v.locations[0].locationId.startsWith('gid://'), 'location id 应为朴素 id');
});

test('[shopify] 加厚：限定 id 寻址投影 price 到目标 variant（gate 粒度，不变量 2）', async () => {
  // multiVariantResponse 等价：两 variant 不同价；限定第二个 → price 取第二个。
  const body = JSON.stringify({
    data: {
      product: {
        id: 'gid://shopify/Product/1',
        title: 'Multi',
        variants: {
          nodes: [
            {
              id: 'gid://shopify/ProductVariant/11',
              sku: 'A',
              price: '10.00',
              inventoryItem: {
                id: 'gid://shopify/InventoryItem/21',
                inventoryLevels: { nodes: [{ location: { id: 'gid://shopify/Location/31' }, quantities: [{ name: 'available', quantity: 5 }] }] },
              },
            },
            {
              id: 'gid://shopify/ProductVariant/12',
              sku: 'B',
              price: '88.00',
              inventoryItem: {
                id: 'gid://shopify/InventoryItem/22',
                inventoryLevels: { nodes: [{ location: { id: 'gid://shopify/Location/31' }, quantities: [{ name: 'available', quantity: 2 }] }] },
              },
            },
          ],
        },
      },
    },
  });
  const fetchFn = (async () => ({ status: 200, text: async () => body } as Response)) as unknown as FetchFn;
  const store = new ShopifyAdapter(shopifyOpts(fetchFn));
  const p = await store.get('1::variant=B');
  assert.equal(p?.price, 88); // 目标 variant 价（非默认首个）
  assert.equal(p?.stock, 2);
});

/**
 * v0.5.1 契约扩展（任务 8）：create 双实现同组断言——成功后 get(newId) 可读、失败无残留实体、
 * isReversible(create) 恒 false。两实现同时通过 = create 契约无平台渗漏（同上方既有维度写法）。
 */

/** productSet 成功响应（含新建商品 gid）。 */
function productSetOk(newGid = 'gid://shopify/Product/999'): string {
  return JSON.stringify({ data: { productSet: { product: { id: newGid }, userErrors: [] } } });
}

const PRODUCT_SET_REJECT = JSON.stringify({
  data: { productSet: { product: null, userErrors: [{ code: 'INVALID', field: ['title'], message: 'Title taken' }] } },
});

/** create 场景脚本化 fetch：先响应 productSet，随后的 get 回读返回新建商品。 */
function scriptedCreateFetch(): FetchFn {
  return (async (_url: string, init: RequestInit) => {
    const body = String(init.body ?? '');
    if (body.includes('productSet')) return { status: 200, text: async () => productSetOk() } as Response;
    return { status: 200, text: async () => productResponse({ id: '999', title: 'New Product' }) } as Response;
  }) as unknown as FetchFn;
}

function draft(): { title: string; variants: { price: number }[] } {
  return { title: 'New Product', variants: [{ price: 15 }] };
}

test('[mock] 维度8 create：成功 → get(newId) 可读', async () => {
  const store = await makeMock();
  const created = await store.create(draft() as any);
  assert.equal(typeof created.id, 'string');
  const readBack = await store.get(created.id);
  assert.ok(readBack);
  assert.equal(readBack!.title, 'New Product');
});

test('[shopify] 维度8 create：成功 → get(newId) 可读（回读真实平台值）', async () => {
  const store = new ShopifyAdapter(shopifyOpts(scriptedCreateFetch()));
  const created = await store.create(draft() as any);
  assert.equal(created.id, '999'); // 朴素 id，不暴露 GID
  const readBack = await store.get(created.id);
  assert.ok(readBack);
  assert.equal(readBack!.title, 'New Product');
});

test('[mock] 维度8 create：失败（failOnCreate）→ 无残留实体', async () => {
  const store = (await makeMock()) as MockProductStore;
  const before = (await store.list()).length;
  store.failOnCreate = true;
  await assert.rejects(() => store.create(draft() as any), (e: unknown) => e instanceof Error);
  assert.equal((await store.list()).length, before); // 无残留
});

test('[shopify] 维度8 create：失败（userErrors）→ 无残留实体（未产生 id，无回读）', async () => {
  const fetchFn = (async (_url: string, init: RequestInit) => {
    const body = String(init.body ?? '');
    if (body.includes('productSet')) return { status: 200, text: async () => PRODUCT_SET_REJECT } as Response;
    return { status: 200, text: async () => JSON.stringify({ data: { product: null } }) } as Response;
  }) as unknown as FetchFn;
  const store = new ShopifyAdapter(shopifyOpts(fetchFn));
  await assert.rejects(
    () => store.create(draft() as any),
    (e: unknown) => e instanceof Error && !(e instanceof UnknownWriteError),
  );
});

for (const name of ['mock', 'shopify'] as const) {
  test(`[${name}] 维度8 create：isReversible(create) 恒 false（双重防线之一，NF-1.3）`, async () => {
    const store: ProductStore =
      name === 'mock' ? await makeMock() : new ShopifyAdapter(shopifyOpts(scriptedCreateFetch()));
    assert.equal(
      store.isReversible!({ toolCall: { name: 'create_product', args: {} } } as any),
      false,
    );
  });
}

/**
 * v0.5.2 补（多 variant create 阻塞 bug 修，§ 契约测覆盖）—— 补上真实触发线上阻塞的场景：
 * 2 个 variant + 1 个区分轴（Color=Red/Blue）。此前唯一的 create 契约测（上方 `draft()`）只用
 * 单 variant，多 variant 路径零覆盖——这正是"mock 测试全绿但真实使用被拦"的根因（见 v0.5.2
 * 修复记录）。双实现同时通过 = 多 variant create 契约无平台渗漏，且补上此前的覆盖空白。
 */

function multiVariantDraft(): { title: string; options: string[]; variants: { sku: string; price: number; optionValues?: { optionName: string; value: string }[] }[] } {
  return {
    title: 'Two Color Tee',
    options: ['Color'],
    variants: [
      { sku: 'TEE-RED', price: 19.99, optionValues: [{ optionName: 'Color', value: 'Red' }] },
      { sku: 'TEE-BLUE', price: 19.99, optionValues: [{ optionName: 'Color', value: 'Blue' }] },
    ],
  };
}

test('[mock] 维度8 create：多 variant + optionValues 齐备 → 成功建 2 个 variant（真实阻塞场景回归）', async () => {
  const store = (await makeMock()) as MockProductStore;
  const created = await store.create(multiVariantDraft() as any);
  assert.equal(typeof created.id, 'string');
  const readBack = await store.get(created.id);
  assert.ok(readBack);
  assert.equal(readBack!.variants?.length, 2);
});

test('[shopify] 维度8 create：多 variant + optionValues 齐备 → 成功建（真实阻塞场景回归）', async () => {
  const store = new ShopifyAdapter(shopifyOpts(scriptedCreateFetch()));
  const created = await store.create(multiVariantDraft() as any);
  assert.equal(created.id, '999');
  const readBack = await store.get(created.id);
  assert.ok(readBack);
});

for (const name of ['mock', 'shopify'] as const) {
  test(`[${name}] 维度8 create：多 variant 缺 optionValues → 前置拒绝，明确指出缺哪个 option（NF-2.2，绝不放行到平台层收到语义不清的协议错）`, async () => {
    const store: ProductStore =
      name === 'mock' ? await makeMock() : new ShopifyAdapter(shopifyOpts(scriptedCreateFetch()));
    const badDraft = {
      title: 'Two Color Tee',
      options: ['Color'],
      variants: [
        { sku: 'TEE-RED', price: 19.99, optionValues: [{ optionName: 'Color', value: 'Red' }] },
        { sku: 'TEE-BLUE', price: 19.99 }, // 缺 optionValues
      ],
    };
    await assert.rejects(
      () => store.create(badDraft as any),
      /missing optionValues for option "Color"/,
    );
  });

  test(`[${name}] 维度8 create：多 variant 完全无 options → 前置拒绝（NF-2.2）`, async () => {
    const store: ProductStore =
      name === 'mock' ? await makeMock() : new ShopifyAdapter(shopifyOpts(scriptedCreateFetch()));
    const badDraft = {
      title: 'Two Color Tee',
      variants: [
        { sku: 'TEE-RED', price: 19.99 },
        { sku: 'TEE-BLUE', price: 19.99 },
      ],
    };
    await assert.rejects(
      () => store.create(badDraft as any),
      /ProductDraft.options must be provided when creating more than one variant/,
    );
  });
}
