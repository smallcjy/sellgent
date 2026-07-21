/**
 * GraphQL 文档 + GID 转换 + 领域意图→variables 翻译（v0.2.1，§4.5）—— 确定性纯逻辑，LLM 不碰。
 *
 * 把内核领域意图（查哪个商品 / 改成什么价 / 什么库存）翻译成 Shopify GraphQL 文档 + variables。
 * 全是可单测纯函数：mutation 名 / input 结构 / GID 格式 / 字段单位绝不经 LLM（避免幻觉错误
 * GraphQL，需求 §2.1「大脑不做手」）。GraphQL 文档为初值，确切字段 / 单位 / location 语义
 * 冒烟期用真实 dev store 凭证核实后固化（§10-4 / NF-5.2）。
 */

import type { Variant, LocationStock, ProductDraft, DraftVariant } from '../../domain/product.js';

export type ShopifyGidType =
  | 'Product'
  | 'ProductVariant'
  | 'InventoryItem'
  | 'Location'
  | 'Order'
  | 'FulfillmentOrder';

/** id ↔ GID 转换（Shopify 用 gid://shopify/<Type>/<id>）。已是 GID 则原样返回（幂等）。 */
export function toGid(id: string, type: ShopifyGidType): string {
  return id.startsWith('gid://') ? id : `gid://shopify/${type}/${id}`;
}

/** 从 GID 取末段数字 id；非 GID 原样返回（内核对外用朴素 id）。 */
export function fromGid(gid: string): string {
  return gid.startsWith('gid://') ? (gid.split('/').pop() ?? gid) : gid;
}

/**
 * 限定 id 解析（v0.3.1，§4.2）—— 多维度写目标定位对内核透明。
 *
 * 内核 / gate / 工具 schema 只见「一个 productId 字符串」；多维度定位（哪个 variant / 哪个
 * location）经此限定 id 编码承载，解析是确定性纯函数（LLM 不碰，可穷举单测，不变量 4）。
 */
export interface QualifiedId {
  productId: string; // 朴素 product id（裸 id 或限定 id 的 product 段）
  variantId?: string; // 指定 variant（缺省 = 默认首个）
  locationId?: string; // 指定 location（缺省 = 默认首个）
}

/**
 * 解析限定 id（§3.1 编码约定）。形态：
 *   "SKU123"                          → { productId:'SKU123' }（裸 id，默认 variant/location，向后兼容）
 *   "SKU123::variant=V9"              → { productId, variantId:'V9' }
 *   "SKU123::variant=V9@location=L3"  → { productId, variantId:'V9', locationId:'L3' }
 * 分隔符 :: / = / @ 不与 Shopify GID（gid://）冲突；非法形态保守只取 product 段（fail-safe）。
 */
export function parseQualifiedId(raw: string): QualifiedId {
  if (raw.startsWith('gid://')) return { productId: raw }; // 已是 GID，原样（幂等）
  const [productPart, ...rest] = raw.split('::');
  const q: QualifiedId = { productId: productPart };
  if (rest.length === 0) return q; // 裸 id（向后兼容）
  for (const seg of rest.join('::').split('@')) {
    const m = /^(variant|location)=(.+)$/.exec(seg);
    if (m?.[1] === 'variant') q.variantId = m[2];
    else if (m?.[1] === 'location') q.locationId = m[2];
  }
  return q;
}

/**
 * 据限定 id 从已查领域 variants 选出写 / 读目标（平台无关版）。
 *
 * 缺省取默认首个（v0.0.1 语义）；指定但找不到 → 对应字段返回 undefined，上层据此抛明确错
 * （绝不静默退默认目标写错，不变量 2 / NF-2.4）。供 Mock 寻址 + 适配器 get 投影 Product.price/stock。
 * variantId 既可匹配 variant.id 也可匹配 variant.sku（SKU 寻址友好）。
 */
export function resolveWriteRef(
  variants: Variant[],
  q: QualifiedId,
): { variant?: Variant; location?: LocationStock } {
  const variant = q.variantId
    ? variants.find((v) => v.id === q.variantId || v.sku === q.variantId)
    : variants[0]; // 默认首个（v0.0.1 语义）
  if (!variant) return {};
  const location = q.locationId
    ? variant.locations.find((l) => l.locationId === q.locationId)
    : variant.locations[0]; // 默认首个 location
  return { variant, location };
}

/**
 * 读商品 query（v0.3.1 加厚，§4.4）。一并拉多 variant（id / sku / price / inventoryItem id）+
 * 各 variant 多 location 当前库存——写路径据此解析 variantId（改价）与 inventoryItemId+locationId
 * （改库存），无需额外往返。variants/inventoryLevels 页大小由 Config 注入（$variantsFirst /
 * $levelsFirst，初值见 config）；超大集分页拉全留运行时冒烟（§1.1）。
 */
export const PRODUCT_QUERY = `
  query($id: ID!, $variantsFirst: Int!, $levelsFirst: Int!) {
    product(id: $id) {
      id
      title
      variants(first: $variantsFirst) {
        nodes {
          id
          sku
          price
          inventoryItem {
            id
            inventoryLevels(first: $levelsFirst) {
              nodes {
                location { id name }
                quantities(names: ["available"]) { name quantity }
              }
            }
          }
        }
      }
    }
  }`;

/** 改价 mutation（初值：productVariantsBulkUpdate，price 为 Money decimal 字符串，§10-4 冒烟核实）。 */
export const PRICE_MUTATION = `
  mutation($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      productVariants { id price }
      userErrors { field message }
    }
  }`;

/**
 * 改库存 mutation（真实 Shopify 2026-04 协议，已用真实 dev store 核对，见 platform_api_reference.md）。
 *
 * 与初版猜测不同的两处真实强制要求：
 *   1. `@idempotent(key: $idempotencyKey)` 指令为必填（缺失 → BAD_REQUEST，真实报错文案见核对记录）；
 *   2. `quantities[]` 每项须带 `changeFromQuantity`（真实值须与平台持久化值一致，否则报
 *      "changeFromQuantity argument no longer matches the persisted quantity"，CAS 语义）。
 * 注意：`InventorySetQuantitiesInput` 顶层**没有** `ignoreCompareQuantity` 字段（已用真实
 * introspection 核对该店 2026-04 schema，只有 `reason`/`name`/`referenceDocumentUri`/`quantities`
 * 四个字段——某些第三方文档描述的 `ignoreCompareQuantity` 在此版本不存在，不可依赖）。
 * 绝对设值语义不变（不变量 4）——只是把「怎么表达绝对设值」按真实协议补齐必填字段。
 */
export const STOCK_MUTATION = `
  mutation($input: InventorySetQuantitiesInput!, $idempotencyKey: String!) {
    inventorySetQuantities(input: $input) @idempotent(key: $idempotencyKey) {
      inventoryAdjustmentGroup { id }
      userErrors { field message }
    }
  }`;

/**
 * 创建商品 mutation（v0.5.1，§1.1 已用 api-doc-browser 核实 2026-04 官方文档）。
 *
 * `productSet(input, synchronous:true)` 一步声明式建出完整商品（title/options/variants/
 * price/inventory），同步返回 `{ product, userErrors }`——三态可干净分类（成功→executed /
 * userErrors→failed / 超时→unknown），不像 `productCreate` 那样把创建切成多段 mutation。
 * `userErrors` 取 `{code,field,message}`（`ProductSetUserError`），`classifyShopifyWrite`
 * 只读 `message`，`code` 多带无害。
 */
export const PRODUCT_SET_MUTATION = `
  mutation($input: ProductSetInput!, $synchronous: Boolean!) {
    productSet(input: $input, synchronous: $synchronous) {
      product { id }
      userErrors { code field message }
    }
  }`;

/**
 * 店铺 location 列表 query（v0.5.3，修复创建阻塞 bug）—— 为「创建时给 variant 预设库存」
 * 确定性解析真实 location id（原则 2：平台 GID 绝不让 LLM 杜撰）。
 *
 * 协议事实（2026-04 官方文档核实，见 platform_api_reference.md）：
 *   - `locations(first, includeInactive=false)` 是标准游标连接，暴露 `nodes { id name isActive isPrimary }`；
 *   - `Shop` 对象在此 API 版本**没有** `primaryLocation` 字段（已核，不可依赖）；
 *   - `Location.isPrimary` 在 2026-04 仍存在（标注 deprecated 但未移除），是识别默认 location 的唯一直连信号；
 *     故解析优先取 `isPrimary` 且 `isActive` 的，退而取首个 `isActive`，再退首个（缺字段安全降级，NF-2.4）。
 * 只取少量字段 + `first:20` 控 cost（绝大多数店 location 数远小于此；超大集不在本版范围）。
 */
export const LOCATIONS_QUERY = `
  query {
    locations(first: 20, includeInactive: false) {
      nodes { id name isActive isPrimary }
    }
  }`;

/**
 * 从 `locations` query 响应解析店铺默认 location 的 GID（确定性纯函数，LLM 不碰）。
 *
 * 择优顺序（NF-2.4 安全降级，绝不杜撰）：isPrimary+isActive → 首个 isActive → 首个 → undefined。
 * 返回原始 GID（`gid://shopify/Location/<n>`）；无任何 location → undefined（上层据此抛明确错，不猜）。
 */
export function extractDefaultLocationId(connection: unknown): string | undefined {
  const nodes = (connection as any)?.nodes;
  if (!Array.isArray(nodes) || nodes.length === 0) return undefined;
  const valid = nodes.filter((n: any) => typeof n?.id === 'string');
  if (valid.length === 0) return undefined;
  const primary = valid.find((n: any) => n.isPrimary === true && n.isActive !== false);
  if (primary) return primary.id;
  const active = valid.find((n: any) => n.isActive !== false);
  return (active ?? valid[0]).id;
}

/**
 * 领域 `ProductDraft` → 平台 `ProductSetInput`（确定性纯映射，LLM 不碰，§1.1 核实的字段对照）。
 *
 * 字段翻译对照（§1.1，v0.5.2 补多 variant 支持）：
 *   title/descriptionHtml/productType/tags → 同名（description→descriptionHtml）
 *   options（string[]）→ productOptions[{name, values}]；values 取各 variant 在该选项轴上
 *     实际用到的取值集合（单 variant / 未提供 optionValues 时退回 'Default' 占位，v0.5.1
 *     已验证路径不变）
 *   images（string[]）→ files[{originalSource}]（只透传引用，不上传/处理，#63 未定）
 *   variants[].sku/price → 顶层同名；weightKg → inventoryItem.measurement.weight
 *     {unit:KILOGRAMS, value}；hsCode → inventoryItem.harmonizedSystemCode；
 *     countryOfOrigin → inventoryItem.countryCodeOfOrigin（后两者只透传存储，不校验/归类，#56）；
 *     inventory[] → inventoryQuantities[{locationId, name:'available', quantity}]（沿用既有
 *     库存语义 available，GID 转换同 setStock 路径）；optionValues[{optionName,value}] →
 *     ProductVariantSetInput.optionValues[{optionName,name}]（>1 variant 时 Shopify 必填，
 *     领域层 validateDraft 已校验齐备性，此处只做字段名翻译）
 */
/**
 * Shopify 对「无自定义选项」商品的隐式默认选项（真实 schema 核实，2026-07-21，见 platform_api_reference.md）。
 *
 * `ProductVariantSetInput.optionValues` 是 `[VariantOptionValueInput!]!`——**每个 variant 必带、非空**
 * （v0.5.3 前只在 >1 variant 时生成，单 variant 漏发 → 平台 INVALID_VARIABLE 在类型层直接拒绝，
 * 早于任何业务校验；这正是 v0.5.1「单 variant 已验证」实为只过了 mock、从未真跑通 Shopify 的根因）。
 * 无自定义选项时 Shopify 的标准形态是单一选项 `Title` 取值 `Default Title`——productOptions 声明它、
 * 每个 variant 的 optionValues 引用它，两处用同一常量保持一致（否则报「引用了未声明的选项值」）。
 */
const DEFAULT_OPTION_NAME = 'Title';
const DEFAULT_OPTION_VALUE = 'Default Title';

export function draftToProductSetInput(
  draft: ProductDraft,
  defaultLocationId?: string, // v0.5.3：inventory[].locationId 缺省时用的店铺默认 location（适配器解析后传入）
): Record<string, unknown> {
  const input: Record<string, unknown> = {
    title: draft.title,
  };
  if (draft.description !== undefined) input.descriptionHtml = draft.description;
  if (draft.productType !== undefined) input.productType = draft.productType;
  if (draft.tags !== undefined) input.tags = draft.tags;
  // 选项轴模型（v0.5.3 修复 INVALID_VARIABLE）：无自定义选项时退回 Shopify 隐式默认单选项
  // Title=Default Title——绝不再出现「有 variant 但无选项轴」这种被平台类型层拒绝的形态。
  // 有自定义选项：用它们（validateDraft 已保证 >1 variant 时每个 variant 覆盖每个 optionName）。
  const hasCustomOptions = draft.options !== undefined && draft.options.length > 0;
  const optionNames = hasCustomOptions ? draft.options! : [DEFAULT_OPTION_NAME];
  // productOptions 声明的 values 须覆盖 variants[].optionValues 引用到的每一个值（否则平台报
  // 「引用了未声明的选项值」）。某选项轴无任何 variant 提供取值时退回默认取值占位（与 variant
  // 侧同一常量，保持一致）。
  input.productOptions = optionNames.map((name) => {
    const values = new Set<string>();
    for (const v of draft.variants) {
      const ov = v.optionValues?.find((o) => o.optionName === name);
      if (ov) values.add(ov.value);
    }
    return {
      name,
      values: values.size > 0 ? [...values].map((value) => ({ name: value })) : [{ name: DEFAULT_OPTION_VALUE }],
    };
  });
  if (draft.images !== undefined) {
    input.files = draft.images.map((originalSource) => ({ originalSource }));
  }
  input.variants = draft.variants.map((v) => draftVariantToProductVariantSetInput(v, defaultLocationId, optionNames));
  return input;
}

/**
 * 单个 variant 翻译（§1.1 `ProductVariantSetInput` / `InventoryItemInput` 字段对照）。
 *
 * `defaultLocationId`（v0.5.3）：适配器解析出的店铺默认 location 朴素 id，用作 inventory 项
 * 缺 locationId 时的兜底——绝不再让上层杜撰 location（原则 2）。某项显式带了 locationId 才用它，
 * 否则一律回退默认 location；两者皆无（连默认都解析不到）→ 跳过该 inventory 项，绝不发出
 * 带非法 location 的写（宁可不预设库存，也不让 INVALID_VARIABLE 整体拒绝，NF-2.4）。
 *
 * `optionNames`（v0.5.3 修复 INVALID_VARIABLE）：本商品的选项轴集合（自定义选项，或无自定义时的
 * `['Title']`）。`optionValues` 是 Shopify 侧 **每个 variant 必带非空** 字段——此处对每个选项轴
 * 都生成一条：该 variant 显式提供了取值则用它，否则退回默认取值占位（与 productOptions 侧同一
 * 常量）。绝不再出现「variant 无 optionValues」的被类型层拒绝形态（这是 v0.5.1 单 variant 只过
 * mock 从未真跑通的根因）。
 */
function draftVariantToProductVariantSetInput(
  v: DraftVariant,
  defaultLocationId: string | undefined,
  optionNames: string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = { price: String(v.price) }; // Money 走 decimal 字符串（沿用 priceVars 约定）
  if (v.sku !== undefined) out.sku = v.sku;
  const inventoryItem: Record<string, unknown> = {};
  if (v.weightKg !== undefined) {
    inventoryItem.measurement = { weight: { unit: 'KILOGRAMS', value: v.weightKg } };
  }
  if (v.hsCode !== undefined) inventoryItem.harmonizedSystemCode = v.hsCode; // 只透传，不归类（#56）
  if (v.countryOfOrigin !== undefined) inventoryItem.countryCodeOfOrigin = v.countryOfOrigin; // 只透传，不校验（#56）
  if (Object.keys(inventoryItem).length > 0) out.inventoryItem = inventoryItem;
  if (v.inventory !== undefined) {
    const quantities = v.inventory
      .map((inv) => {
        const loc = inv.locationId ?? defaultLocationId; // 缺省回退店铺默认 location（v0.5.3）
        if (loc === undefined) return null; // 连默认都无 → 跳过（绝不发非法 location，NF-2.4）
        return { locationId: toGid(loc, 'Location'), name: 'available', quantity: inv.quantity };
      })
      .filter((q): q is { locationId: string; name: string; quantity: number } => q !== null);
    if (quantities.length > 0) out.inventoryQuantities = quantities;
  }
  // `ProductVariantSetInput.optionValues` 是 [VariantOptionValueInput!]!——每个 variant 对每个
  // 选项轴都必须有一条（v0.5.3：单 variant 无自定义选项时对 Title 轴填 Default Title；多 variant
  // 由 validateDraft 保证已覆盖每个 optionName）。字段名翻译：领域 optionName/value → 平台
  // optionName/name（Shopify 的 name 指「取值」，optionName 指「选项名」，翻译层归一避免混淆，不变量 4）。
  out.optionValues = optionNames.map((optionName) => {
    const ov = v.optionValues?.find((o) => o.optionName === optionName);
    return { optionName, name: ov ? ov.value : DEFAULT_OPTION_VALUE };
  });
  return out;
}

/**
 * 从 `productSet` 响应节点取新建商品的平台 GID（§1.1 `ProductSetPayload.product.id`）。
 * 缺失 → undefined（上层据此判 unknown，不猜一个 id，NF-2.4）。
 */
export function extractCreatedProductId(payload: unknown): string | undefined {
  const id = (payload as any)?.product?.id;
  return typeof id === 'string' ? id : undefined;
}

/**
 * 列表 query（v0.2.2，§4.5 / §6 定档）—— products 连接 + 游标分页，字段对齐单商品 PRODUCT_QUERY。
 *
 * 协议形态动笔期已核（§1.1，2026-04 官方文档）：products 连接暴露 `nodes`（简写合法）、
 * 标准游标参数 `first`/`after`、`pageInfo { hasNextPage endCursor }`。`first` 由 Config 注入
 * （初值 50，page size 真实上限留冒烟核实，§10-2）。`extensions.cost` 响应自带、不在文档里显式写。
 */
export const LIST_QUERY = `
  query($first: Int!, $after: String, $variantsFirst: Int!, $levelsFirst: Int!) {
    products(first: $first, after: $after) {
      nodes {
        id
        title
        variants(first: $variantsFirst) {
          nodes {
            id
            sku
            price
            inventoryItem {
              id
              inventoryLevels(first: $levelsFirst) {
                nodes {
                  location { id name }
                  quantities(names: ["available"]) { name quantity }
                }
              }
            }
          }
        }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

/** 列表分页 variables（确定性翻译，LLM 不碰；after 为上页 endCursor，首页 null）。 */
export function listVars(
  first: number,
  after: string | null,
  variantsFirst = 1,
  levelsFirst = 1,
): Record<string, unknown> {
  return { first, after: after ?? null, variantsFirst, levelsFirst };
}

/**
 * 从 product query 结果节点解析写路径所需引用（确定性，可对拍）。
 * 缺字段安全降级为 undefined，绝不杜撰（NF-2.4）；上层据此决定能否写 / 降级 null。
 */
export interface VariantRef {
  variantId?: string; // GID，改价需要
  price?: number; // 当前价格（映射 Product.price）
  inventoryItemId?: string; // GID，改库存需要
  locationId?: string; // GID，默认单 location（多 location 留 v0.3.0）
  available?: number; // 当前可用库存（映射 Product.stock）
}

export function extractVariantRef(product: unknown): VariantRef {
  const node = (product as any)?.variants?.nodes?.[0];
  if (!node) return {};
  const level = node.inventoryItem?.inventoryLevels?.nodes?.[0];
  const availEntry = level?.quantities?.find?.((q: any) => q?.name === 'available');
  return {
    variantId: typeof node.id === 'string' ? node.id : undefined,
    price: toNumberOrUndef(node.price),
    inventoryItemId: typeof node.inventoryItem?.id === 'string' ? node.inventoryItem.id : undefined,
    locationId: typeof level?.location?.id === 'string' ? level.location.id : undefined,
    available: toNumberOrUndef(availEntry?.quantity),
  };
}

/**
 * 加厚解析（v0.3.1，§4.4）：product query 节点 → 平台无关领域 Variant[]（多 variant / 多 location）。
 *
 * 关键边界（不变量 4 / NF-2.3）：返回的是**领域语义**——id / locationId 转朴素 id（fromGid，
 * 不暴露 GID）、字段名 variant / sku / locations / available（无 inventoryItem / GID 平台符号）。
 * 写路径所需平台 GID 不在此返回，另由 resolveRawWriteRef 从同一原始节点解析（留适配器内）。
 * 缺字段安全降级（缺 variants → []，缺 price → 0，缺 sku → undefined；NF-2.4）。
 */
export function extractVariants(product: unknown): Variant[] {
  const nodes = (product as any)?.variants?.nodes;
  if (!Array.isArray(nodes)) return [];
  const out: Variant[] = [];
  for (const node of nodes) {
    if (!node || typeof node.id !== 'string') continue; // 无 id 的 variant 跳过（不杜撰）
    const levels = node.inventoryItem?.inventoryLevels?.nodes;
    const locations: LocationStock[] = Array.isArray(levels)
      ? levels
          .map((lv: any): LocationStock | null => {
            const locGid = lv?.location?.id;
            if (typeof locGid !== 'string') return null;
            const availEntry = lv?.quantities?.find?.((q: any) => q?.name === 'available');
            return {
              locationId: fromGid(locGid),
              locationName: typeof lv?.location?.name === 'string' ? lv.location.name : undefined,
              available: toNumberOrUndef(availEntry?.quantity) ?? 0,
            };
          })
          .filter((l: LocationStock | null): l is LocationStock => l != null)
      : [];
    out.push({
      id: fromGid(node.id),
      sku: typeof node.sku === 'string' ? node.sku : undefined,
      price: toNumberOrUndef(node.price) ?? 0,
      locations,
    });
  }
  return out;
}

/**
 * 写路径平台引用（v0.3.1，§4.4）—— 含平台 GID，**绝不进领域 Variant**（不变量 4）。
 * 缺字段为 undefined；上层据此抛明确错（绝不静默写错目标，NF-2.4）。
 */
export interface RawVariantRef {
  variantId?: string; // GID，改价需要
  inventoryItemId?: string; // GID，改库存需要
  locationId?: string; // GID，改库存需要
  /**
   * 目标 location 当前真实库存值（真实协议核对新增）—— `inventorySetQuantities` 的
   * `changeFromQuantity` 参数须要。取自同一次查询响应，不额外发起网络往返。缺字段 undefined
   * （NF-2.4，不杜撰），上层据此抛明确错而非猜一个值当 changeFromQuantity。
   */
  currentAvailable?: number;
}

/**
 * 据限定 id 从原始 query 节点解析写目标平台 ref（GID 形态，供写路径）。
 *
 * variantId 缺省取首个 variant；指定则匹配 fromGid(node.id) 或 node.sku（SKU 寻址）。
 * locationId 缺省取该 variant 首个 level；指定则匹配 fromGid(level.location.id)。
 * 找不到对应目标 → 相应 GID 字段 undefined（上层抛明确错，不变量 2 / NF-2.4）。
 */
export function resolveRawWriteRef(product: unknown, q: QualifiedId): RawVariantRef {
  const nodes = (product as any)?.variants?.nodes;
  if (!Array.isArray(nodes)) return {};
  const node = q.variantId
    ? nodes.find(
        (n: any) =>
          typeof n?.id === 'string' && (fromGid(n.id) === q.variantId || n.sku === q.variantId),
      )
    : nodes[0];
  if (!node || typeof node.id !== 'string') return {};
  const levels = node.inventoryItem?.inventoryLevels?.nodes;
  const level = Array.isArray(levels)
    ? q.locationId
      ? levels.find(
          (lv: any) => typeof lv?.location?.id === 'string' && fromGid(lv.location.id) === q.locationId,
        )
      : levels[0]
    : undefined;
  const availEntry = level?.quantities?.find?.((q: any) => q?.name === 'available');
  return {
    variantId: node.id,
    inventoryItemId:
      typeof node.inventoryItem?.id === 'string' ? node.inventoryItem.id : undefined,
    // 指定了 location 但找不到 → undefined（上层抛错）；未指定但无任何 level → 也 undefined。
    locationId: typeof level?.location?.id === 'string' ? level.location.id : undefined,
    // 目标 location 当前真实库存（真实协议核对新增，changeFromQuantity 须要）；缺字段 undefined（NF-2.4）。
    currentAvailable: toNumberOrUndef(availEntry?.quantity),
  };
}

/**
 * 领域意图 → 改价 variables（绝对设值；价格转 decimal 字符串，单位 / 币种冒烟核实，§10-4）。
 * variantId 由 extractVariantRef 解析后传入（确定性，LLM 不碰）。
 */
export function priceVars(productId: string, variantId: string, price: number): Record<string, unknown> {
  return {
    productId: toGid(productId, 'Product'),
    variants: [{ id: toGid(variantId, 'ProductVariant'), price: String(price) }], // 绝对设值（不变量 4）
  };
}

/**
 * 领域意图 → 改库存 variables（绝对设值；inventoryItemId + locationId 由查询解析，单 location，§10-4）。
 * quantity 为绝对目标值——绝对语义天然幂等于结果，不做相对增减（不变量 4）。
 *
 * 真实协议核对新增两个必填项（见 STOCK_MUTATION 注释）：
 *   - changeFromQuantity：真实当前库存值（由 resolveRawWriteRef 解出，调用方传入）。
 *     ⚠️ `ignoreCompareQuantity` 曾以为可作替代方案跳过此项，但用真实 dev store 的 introspection
 *     核对：`InventorySetQuantitiesInput` 顶层压根没有这个字段（`Field is not defined on
 *     InventorySetQuantitiesInput`）——网上/文档描述的可能是另一 API 版本或店铺配置，此项目
 *     实际接的 2026-04 版本没有该字段，故不使用，只依赖真实 changeFromQuantity（已用真实网络验证成功）；
 *   - idempotencyKey：每次写调用生成的新随机值（调用方传入，如 randomUUID()）。
 */
export function stockVars(
  inventoryItemId: string,
  locationId: string,
  stock: number,
  changeFromQuantity: number,
  idempotencyKey: string,
): Record<string, unknown> {
  return {
    input: {
      name: 'available',
      reason: 'correction',
      quantities: [
        {
          inventoryItemId: toGid(inventoryItemId, 'InventoryItem'),
          locationId: toGid(locationId, 'Location'),
          quantity: stock, // 绝对值（不变量 4）
          changeFromQuantity, // 真实协议必填（真实当前值，已用真实网络验证成功）
        },
      ],
    },
    idempotencyKey,
  };
}

function toNumberOrUndef(v: unknown): number | undefined {
  if (v == null) return undefined;
  const n = typeof v === 'string' ? Number(v) : (v as number);
  return Number.isFinite(n) ? n : undefined;
}
