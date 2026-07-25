/**
 * 临时存根：writeOutcome 类型定义。
 *
 * 用于让依赖这些类型的代码能编译通过（loop.ts、rollback.ts）。
 * 将在 v0.7.0 完全移除，替换为 BrowserOperationResult。
 *
 * ⚠️ DO NOT USE - 仅用于类型检查
 */

/**
 * @deprecated 将在 v0.7.0 移除，使用 BrowserOperationResult 替代
 */
export class UnknownWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnknownWriteError';
  }
}
