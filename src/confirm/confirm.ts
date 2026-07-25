/**
 * 人工确认节点。
 *
 * 写工具执行前必须渲染操作预览并取得用户显式确认。
 * 提示函数 (ask) 注入，便于单测注入可控输入。
 */

/** 商品操作预览四要素。 */
export interface ProductOperationPreview {
  /** Preserves existing product literals while making browser previews discriminated. */
  kind?: 'product';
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

/** Browser previews only retain semantic, redacted facts. */
export interface BrowserOperationPreview {
  kind: 'browser';
  action: string;
  page: string;
  target: string;
  change: string;
}

export type OperationPreview = ProductOperationPreview | BrowserOperationPreview;

/** 取一行用户输入的函数（CLI 注入真实 readline，测试注入桩）。 */
export type AskFn = (prompt: string) => Promise<string>;

// 着色 / 字形来自 CLI 呈现样式层（display-only）。非 TTY / 测试下自动降级为纯文本，
// 故下方对 action / 值 / 箭头的包裹不会破坏 confirm 单测的子串断言。
import { rule, dim, yellow, cyan, glyph } from '../cli/style.js';

export function renderPreview(p: OperationPreview): string {
  const line = rule(50);
  if ('kind' in p && p.kind === 'browser') {
    return [
      line,
      `${yellow(glyph.warn)} Pending operation: ${p.action}`,
      `  Page: ${cyan(p.page)}`,
      `  Target: ${p.target}`,
      `  Change: ${p.change}`,
      line,
    ].join('\n');
  }
  return [
    line,
    `${yellow(glyph.warn)} Pending operation: ${p.action}`,
    `  Product: ${cyan(p.productId)} ${dim('·')} ${p.productTitle}`,
    `  ${p.field}: ${p.currentValue}  ${dim(glyph.arrow)}  ${p.targetValue}`,
    line,
  ].join('\n');
}

/**
 * 展示预览并征求确认。仅 y / yes（大小写不敏感）视为确认；
 * 其余一律取消（默认安全方向）。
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

// ── 分级确认扩展 ──────────────────────────────────────────────
// 既有 confirmOperation / askBatchChoice 一字不动（确认执行器复用不替换）。
// 下面新增 double_confirm 第二道 + 风险标注，供管控契约层在「确认之前」调用。

/** 风险等级（与 agent/types.ts RiskLevel 对应；此处独立声明避免反向依赖）。 */
export type PreviewRisk = 'low' | 'medium' | 'high';

/**
 * double_confirm 第二道：要求输入全词 `yes`（比单 y 更强），
 * 其余一律未确认（默认安全方向）。CLI 确认等待中 Ctrl+C → ask 返回空 → 未确认。
 */
export async function confirmStrong(
  _preview: OperationPreview,
  ask: AskFn,
): Promise<boolean> {
  const answer = (
    await ask(
      'This is a high-risk operation. Type "yes" in full to confirm, anything else cancels: ',
    )
  )
    .trim()
    .toLowerCase();
  return answer === 'yes'; // 仅全词 yes；单 y 不够（强度更高）
}

/**
 * 预览风险标注：返回一个新的 OperationPreview，把风险等级标注与
 * 硬门「manual-required」说明并入 action 字段。这样既有 confirmOperation / confirmStrong
 * （内部调 renderPreview）无需改动即可显示风险（确认执行器复用不替换）。
 * high → [HIGH RISK]、medium → [MEDIUM RISK]；命中硬门 → 追加 manual-required。
 */
export function decoratePreviewWithRisk(
  p: OperationPreview,
  risk: PreviewRisk,
  sensitive: boolean,
): OperationPreview {
  const tag =
    risk === 'high' ? '[HIGH RISK] ' : risk === 'medium' ? '[MEDIUM RISK] ' : '';
  const note = sensitive
    ? ' (manual confirmation required, cannot be skipped)'
    : '';
  return { ...p, action: `${tag}${p.action}${note}` };
}

// ── 批量确认原语 ──────────────────────────────────────────────
// 单写 y/n（confirmOperation / renderPreview）原样保留；下面是新增的批量层。

/** 批量确认的三态选择。 */
export type BatchChoice = 'approve_all' | 'review_each' | 'cancel';

/**
 * 批量预览汇总：逐项列出操作类型、商品(ID+标题)、旧值→新值（完整披露）。
 * approve all 覆盖的正是这一份「已全披露集合」，故不构成绕过门控。
 */
export function renderBatchSummary(previews: OperationPreview[]): string {
  const line = rule(50);
  const items = previews.map(
    (p, i) =>
      'kind' in p && p.kind === 'browser'
        ? `  ${dim(`${i + 1}.`)} ${p.action} ${dim('·')} ${cyan(p.page)}` +
          `\n     ${p.target}: ${p.change}`
        : `  ${dim(`${i + 1}.`)} ${p.action} ${dim('·')} ${cyan(p.productId)} ${p.productTitle}` +
          `\n     ${p.field}: ${p.currentValue}  ${dim(glyph.arrow)}  ${p.targetValue}`,
  );
  return [
    line,
    `${yellow(glyph.warn)} ${previews.length} pending write operations:`,
    ...items,
    line,
  ].join('\n');
}

/**
 * 展示批量汇总并取三态选择：approve all / review each / cancel。
 * 仅显式的 approve / review 关键字被接受，其余输入（含空 / 乱输入）一律归 cancel
 * （默认安全方向）。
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
