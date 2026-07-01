/**
 * GraphQL 文档 + GID 转换 + 领域意图→variables 翻译（v0.2.1，§4.5）—— 确定性纯逻辑，LLM 不碰。
 *
 * 把内核领域意图（查哪个商品 / 改成什么价 / 什么库存）翻译成 Shopify GraphQL 文档 + variables。
 * 全是可单测纯函数：mutation 名 / input 结构 / GID 格式 / 字段单位绝不经 LLM（避免幻觉错误
 * GraphQL，需求 §2.1「大脑不做手」）。GraphQL 文档为初值，确切字段 / 单位 / location 语义
 * 冒烟期用真实 dev store 凭证核实后固化（§10-4 / NF-5.2）。
 */

import type { Variant, LocationStock } from '../../domain/product.js';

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

/** 改库存 mutation（初值：inventorySetQuantities，绝对设值，§10-4 冒烟核实 location / @idempotent）。 */
export const STOCK_MUTATION = `
  mutation($input: InventorySetQuantitiesInput!) {
    inventorySetQuantities(input: $input) {
      inventoryAdjustmentGroup { id }
      userErrors { field message }
    }
  }`;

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
  return {
    variantId: node.id,
    inventoryItemId:
      typeof node.inventoryItem?.id === 'string' ? node.inventoryItem.id : undefined,
    // 指定了 location 但找不到 → undefined（上层抛错）；未指定但无任何 level → 也 undefined。
    locationId: typeof level?.location?.id === 'string' ? level.location.id : undefined,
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
 */
export function stockVars(
  inventoryItemId: string,
  locationId: string,
  stock: number,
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
        },
      ],
    },
  };
}

function toNumberOrUndef(v: unknown): number | undefined {
  if (v == null) return undefined;
  const n = typeof v === 'string' ? Number(v) : (v as number);
  return Number.isFinite(n) ? n : undefined;
}
