/**
 * 管控契约层核心。
 *
 * gateDecision 裁决管线：风险定级 → 硬门 → 策略 → 硬门后置改写。全是确定性纯函数，
 * LLM 不参与风险自评（避免给自己的危险操作打低分）。
 *
 * 关键不变量：
 *  - 风险只上调不下调：classifyRisk 只用 escalate。
 *  - 硬门不可绕过：isSensitive 命中 + 策略 auto_approve → 后置改写
 *    为 double_confirm；改写后不再经任何策略。
 *  - fail-closed 兜底：缺省 baseRisk → medium；current 查不到 → 偏严（high + sensitive）。
 *  - 策略异常 / 非法值 → double_confirm。
 */

import type { Tool } from '../tools/registry.js';
import type { Product } from '../domain/pageContext.js';
import type { Policy } from './policy.js';
import type {
  RiskLevel,
  Decision,
  GateResult,
  PolicyContext,
} from './types.js';

/**
 * 风险阈值（经 config 注入；硬门阈值是红线、比一般 high 更严）。
 * 注意：这里没有「禁用硬门」字段——硬门是内核红线，Config 物理上引用不到它。
 */
export interface RiskThresholds {
  /** 一般高危：降价跌幅超此 → high（默认 0.5）。 */
  priceDropHighPct: number;
  /** 硬门红线：降价跌幅超此 → 命中硬门（默认 0.7）。 */
  priceDropGatePct: number;
  /** 库存波动超此占比 → high（默认 0.5）。 */
  stockChangeHighPct: number;
}

export interface RedactedPageSummary {
  origin: string;
  path: string;
}

export interface RedactedElementSummary {
  description: string;
  role?: string;
}

export type GateSubject =
  | { kind: 'product'; current?: Product }
  | { kind: 'browser'; page: RedactedPageSummary; element?: RedactedElementSummary }
  | { kind: 'unknown' };

const ORDER: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2 };

/** 单调上调：取较高的一档，绝不降级。 */
export function escalate(a: RiskLevel, b: RiskLevel): RiskLevel {
  return ORDER[a] >= ORDER[b] ? a : b;
}

/** 计算 update_stock 的目标绝对库存（absolute 直取 value；delta 在当前值上加）。 */
function targetStock(args: any, current: Product): number {
  return args.mode === 'absolute'
    ? Number(args.value)
    : current.stock + Number(args.value);
}

function productCurrent(subject: Product | GateSubject | undefined): Product | undefined {
  if (!subject || !('kind' in subject)) return subject as Product | undefined;
  return subject.kind === 'product' ? subject.current : undefined;
}

function uncertainSubject(subject: Product | GateSubject | undefined): boolean {
  return !!subject && 'kind' in subject && subject.kind !== 'product';
}

/**
 * 风险定级器（纯函数）：取 baseRisk 基线，跑确定性规则只上调。
 * fail-closed：缺省 baseRisk → medium；current 查不到（store 无此商品）→ 按更高档兜底。
 */
export function classifyRisk(
  tool: Tool<any>,
  args: any,
  current: Product | GateSubject | undefined,
  th: RiskThresholds,
): RiskLevel {
  if (tool.kind === 'read') return 'low';
  let risk: RiskLevel = tool.baseRisk ?? 'medium'; // 写默认 ≥ medium（最危险假设兜底）
  const product = productCurrent(current);
  if (uncertainSubject(current) || !product) return escalate(risk, 'high'); // fail-closed

  if (tool.name === 'update_price') {
    const newPrice = Number(args.newPrice);
    if (product.price > 0) {
      const drop = (product.price - newPrice) / product.price; // 跌幅占比
      if (drop > th.priceDropHighPct) risk = escalate(risk, 'high'); // 大幅降价 → high
    }
  } else if (tool.name === 'update_stock') {
    const target = targetStock(args, product);
    if (target <= 0) {
      risk = escalate(risk, 'high'); // 库存归零 → high
    } else if (product.stock > 0) {
      const delta = Math.abs(target - product.stock) / product.stock;
      if (delta > th.stockChangeHighPct) risk = escalate(risk, 'high'); // 库存大幅波动 → high
    }
  }
  return risk; // 只 escalate，绝不下调
}

/**
 * 硬门（纯函数）：命中敏感操作 → true。清单 / 阈值是内核常量 + 注入阈值，
 * Config 不暴露禁用开关。当前覆盖：库存清零、降价超硬门红线阈值。
 */
export function isSensitive(
  tool: Tool<any>,
  args: any,
  current: Product | GateSubject | undefined,
  th: RiskThresholds,
): boolean {
  if (tool.kind === 'read') return false;
  const product = productCurrent(current);
  if (uncertainSubject(current) || !product) return true; // fail-closed
  if (tool.name === 'update_stock') {
    const target = targetStock(args, product);
    if (target <= 0 && product.stock > 0) return true; // 库存清零（红线）
  }
  if (tool.name === 'update_price' && product.price > 0) {
    const drop = (product.price - Number(args.newPrice)) / product.price;
    if (drop > th.priceDropGatePct) return true; // 降价超硬门阈值（红线）
  }
  return false;
}

function isRiskLevel(value: unknown): value is RiskLevel {
  return value === 'low' || value === 'medium' || value === 'high';
}

function toGateSubject(subject: Product | GateSubject | undefined): GateSubject {
  if (!subject) return { kind: 'unknown' };
  if ('kind' in subject) return subject;
  return { kind: 'product', current: subject };
}

function isValidDecision(d: unknown): d is Decision {
  return (
    d === 'auto_approve' ||
    d === 'confirm' ||
    d === 'double_confirm' ||
    d === 'deny'
  );
}

/**
 * 裁决管线（纯函数）：定级 → 硬门 → 策略 → 后置改写。
 * 这是「凭什么强度放行一个写」的唯一裁决入口（正向写、回滚逆向写共用）。
 */
export function gateDecision(
  tool: Tool<any>,
  args: any,
  current: Product | undefined,
  policy: Policy,
  th: RiskThresholds,
): GateResult;
export function gateDecision(
  tool: Tool<any>,
  args: any,
  subject: GateSubject,
  policy: Policy,
  th: RiskThresholds,
): GateResult;
export function gateDecision(
  tool: Tool<any>,
  args: any,
  subject: Product | GateSubject | undefined,
  policy: Policy,
  th: RiskThresholds,
): GateResult {
  let effectiveRisk = classifyRisk(tool, args, subject, th);
  let sensitive = isSensitive(tool, args, subject, th);
  try {
    const assessed = tool.assessRisk?.(args, toGateSubject(subject), th);
    if (!assessed || !isRiskLevel(assessed.risk) || typeof assessed.sensitive !== 'boolean') {
      throw new Error('Malformed risk assessment');
    }
    effectiveRisk = escalate(effectiveRisk, assessed.risk);
    sensitive ||= assessed.sensitive;
  } catch {
    if (tool.assessRisk) {
      effectiveRisk = 'high';
      sensitive = true;
    }
  }
  const ctx: PolicyContext = {
    toolName: tool.name,
    args,
    effectiveRisk,
    isSensitive: sensitive,
  };

  let decision: Decision;
  try {
    decision = policy.decide(ctx);
    if (!isValidDecision(decision)) decision = 'double_confirm'; // 非法值 → 兜底人工
  } catch {
    decision = 'double_confirm'; // 策略抛错 → fail-closed
  }

  // 硬门后置兜底：命中硬门 + 策略放行 → 强制改写为人工二次确认。
  // 改写后不再经任何策略，策略再宽松也打不穿这一层。
  if (sensitive && decision === 'auto_approve') decision = 'double_confirm';

  return { effectiveRisk, sensitive, decision };
}

/**
 * 意图键（纯函数）：rawInstruction + targetId + field。
 * 不纳入目标值方向——同一目标同一字段的反复试探（无论换什么目标值）都算同一意图，
 * 这样「换个参数重发」才会被拒绝累计截停。
 *
 * targetId 是领域无关的定位符，调用方传 `args.productId ?? args.orderId`，
 * 这样订单批量履约（多个不同 orderId）能各自独立计入拒绝累计，
 * 不会退化成同一批共享一个 key。
 */
export function intentKey(
  rawInstruction: string,
  toolName: string,
  targetId: string,
): string {
  const field =
    toolName === 'update_price'
      ? 'price'
      : toolName === 'update_stock'
        ? 'stock'
        : toolName;
  return `${rawInstruction}::${targetId}::${field}`;
}
