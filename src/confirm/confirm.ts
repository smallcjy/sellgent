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

// ── v0.0.3 批量确认原语 ──────────────────────────────────────────────
// 单写 y/n（confirmOperation / renderPreview）原样保留；下面是新增的批量层。
// 三样本均无此层，是本项目误操作防护的差异化自研（实现计划 §4.3）。

/** 批量确认的三态选择。 */
export type BatchChoice = 'approve_all' | 'review_each' | 'cancel';

/**
 * 批量预览汇总：逐项列出操作类型、商品(ID+标题)、旧值→新值（NF-1.1 完整披露）。
 * approve all 覆盖的正是这一份「已全披露集合」，故不构成绕过门控。
 */
export function renderBatchSummary(previews: OperationPreview[]): string {
  const line = '─'.repeat(50);
  const items = previews.map(
    (p, i) =>
      `  ${i + 1}. ${p.action} · ${p.productId} ${p.productTitle}` +
      `\n     ${p.field}: ${p.currentValue}  →  ${p.targetValue}`,
  );
  return [
    line,
    `⚠ ${previews.length} pending write operations:`,
    ...items,
    line,
  ].join('\n');
}

/**
 * 展示批量汇总并取三态选择：approve all / review each / cancel。
 * 仅显式的 approve / review 关键字被接受，其余输入（含空 / 乱输入）一律归 cancel
 * （默认安全方向，NF-1.4）。
 */
export async function askBatchChoice(
  previews: OperationPreview[],
  ask: AskFn,
): Promise<BatchChoice> {
  const answer = (
    await ask(
      `${renderBatchSummary(previews)}\nApprove all / review each / cancel? (a/r/c): `,
    )
  )
    .trim()
    .toLowerCase();
  if (answer === 'a' || answer === 'approve' || answer === 'approve all') {
    return 'approve_all';
  }
  if (answer === 'r' || answer === 'review' || answer === 'review each') {
    return 'review_each';
  }
  return 'cancel'; // 默认安全方向
}
