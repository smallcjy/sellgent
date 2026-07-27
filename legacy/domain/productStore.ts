/**
 * 临时存根：ProductStore/OrderStore 接口定义。
 *
 * 用于让依赖这些类型的代码能编译通过（gate.ts、rollback.ts、loop.ts）。
 * 这些接口将在 v0.7.0 完全移除，替换为 BrowserDriver。
 *
 * ⚠️ DO NOT IMPLEMENT - 仅用于类型检查
 */

import type { Product } from './pageContext.js';
import type { OperationLogEntry } from '../logging/operationLog.js';

/**
 * @deprecated 将在 v0.7.0 移除，使用 BrowserDriver 替代
 */
export interface ProductStore {
  get(id: string): Promise<Product | null>;
  setPrice(id: string, newPrice: number): Promise<OperationResult<Product>>;
  setStock(id: string, newStock: number): Promise<OperationResult<Product>>;
  isReversible?(entry: OperationLogEntry): boolean;
}

/**
 * @deprecated 将在 v0.7.0 移除
 */
export interface OrderStore {
  isReversible?(entry: OperationLogEntry): boolean;
}

/**
 * @deprecated 将在 v0.7.0 移除，使用 BrowserOperationResult 替代
 */
export interface OperationResult<T> {
  status: 'executed' | 'failed' | 'unknown';
  data?: T;
  error?: string;
}
