/**
 * 人工确认节点 —— v0.0.1 核心（NF-1.1~1.3）。
 *
 * 写工具执行前必须渲染操作预览并取得用户显式确认。
 * 提示函数 (ask) 注入，便于单测注入可控输入。
 */

/** 操作预览四要素（NF-1.2）。 */
export interface OperationPreview {
  /** 操作类型，如「修改价格」「修改库存」。 */
  action: string;
  /** 目标商品 ID。 */
  productId: string;
  /** 目标商品标题。 */
  productTitle: string;
  /** 变更字段名，如「价格」「库存」。 */
  field: string;
  /** 当前值（实时查 store 得到，不取 LLM 值）。 */
  currentValue: string;
  /** 目标值。 */
  targetValue: string;
}

/** 取一行用户输入的函数（CLI 注入真实 readline，测试注入桩）。 */
export type AskFn = (prompt: string) => Promise<string>;

export function renderPreview(p: OperationPreview): string {
  const line = '─'.repeat(50);
  return [
    line,
    `⚠ Pending operation: ${p.action}`,
    `  Product: ${p.productId} · ${p.productTitle}`,
    `  ${p.field}: ${p.currentValue}  →  ${p.targetValue}`,
    line,
  ].join('\n');
}

/**
 * 展示预览并征求确认。仅 y / yes（大小写不敏感）视为确认；
 * 其余一律取消（默认安全方向，NF-1.4）。
 */
export async function confirmOperation(
  preview: OperationPreview,
  ask: AskFn,
): Promise<boolean> {
  const answer = (await ask(`${renderPreview(preview)}\nConfirm execution? (y/N): `))
    .trim()
    .toLowerCase();
  return answer === 'y' || answer === 'yes';
}
