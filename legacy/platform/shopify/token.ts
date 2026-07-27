/**
 * 临时存根：Shopify token 获取。
 *
 * 用于让 config.ts 能编译通过。
 * 将在 v0.7.0 完全移除（不再需要 Shopify 特定逻辑）。
 *
 * ⚠️ DO NOT USE - 仅用于类型检查
 */

/**
 * @deprecated 将在 v0.7.0 移除
 */
export async function fetchShopifyToken(_params: any): Promise<any> {
  throw new Error('Shopify integration removed. See REFACTOR_TODO.md');
}
