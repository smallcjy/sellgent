/**
 * 临时存根：OrderStore 接口定义。
 *
 * 用于让依赖这些类型的代码能编译通过。
 * 将在 v0.7.0 完全移除。
 *
 * ⚠️ DO NOT IMPLEMENT - 仅用于类型检查
 */

import type { OperationLogEntry } from '../logging/operationLog.js';

/**
 * @deprecated 将在 v0.7.0 移除
 */
export interface OrderStore {
  isReversible?(entry: OperationLogEntry): boolean;
}
