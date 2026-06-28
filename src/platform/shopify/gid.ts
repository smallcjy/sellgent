/**
 * GraphQL 文档 + GID 转换 + 领域意图→variables 翻译（v0.2.1，§4.5）—— 确定性纯逻辑，LLM 不碰。
 *
 * 把内核领域意图（查哪个商品 / 改成什么价 / 什么库存）翻译成 Shopify GraphQL 文档 + variables。
 * 全是可单测纯函数：mutation 名 / input 结构 / GID 格式 / 字段单位绝不经 LLM（避免幻觉错误
 * GraphQL，需求 §2.1「大脑不做手」）。GraphQL 文档为初值，确切字段 / 单位 / location 语义
 * 冒烟期用真实 dev store 凭证核实后固化（§10-4 / NF-5.2）。
 */

export type ShopifyGidType = 'Product' | 'ProductVariant' | 'InventoryItem' | 'Location';

/** id ↔ GID 转换（Shopify 用 gid://shopify/<Type>/<id>）。已是 GID 则原样返回（幂等）。 */
export function toGid(id: string, type: ShopifyGidType): string {
  return id.startsWith('gid://') ? id : `gid://shopify/${type}/${id}`;
}

/** 从 GID 取末段数字 id；非 GID 原样返回（内核对外用朴素 id）。 */
export function fromGid(gid: string): string {
  return gid.startsWith('gid://') ? (gid.split('/').pop() ?? gid) : gid;
}

/**
 * 读商品 query（初值，§10-4 冒烟核实字段）。单页可达、不拉全量（不做游标分页，留 v0.2.2）。
 * 一并拉 variant id / price / inventoryItem id / 当前库存 / 默认单 location——写路径据此解析
 * variantId（改价）与 inventoryItemId+locationId（改库存），无需额外往返。
 */
export const PRODUCT_QUERY = `
  query($id: ID!) {
    product(id: $id) {
      id
      title
      variants(first: 1) {
        nodes {
          id
          price
          inventoryItem {
            id
            inventoryLevels(first: 1) {
              nodes {
                location { id }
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
