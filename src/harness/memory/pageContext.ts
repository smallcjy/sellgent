/** Memory 用于限定召回作用域并验证证据新鲜度的最小页面状态。 */
export interface PageMemoryContext {
  currentUrl(signal?: AbortSignal): Promise<string>;
  structure(signal?: AbortSignal): Promise<{ text: string }>;
}
