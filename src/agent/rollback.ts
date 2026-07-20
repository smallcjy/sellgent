/**
 * 回滚服务（v0.0.5，实现计划 §4.3）—— 回滚侧主角。
 *
 * 读 OperationLog 审计 → 构造逆向写预览（当前值实时查 store、目标值取审计 before）
 * → 复用既有确认门（confirmOperation / askBatchChoice）唯一通路 → 绝对设值还原
 * → 记 rolledback 审计。逆序逐条、独立确认、允许部分成功（NF-1.3~1.6）。
 *
 * 关键不变量（守需求 §5.1）：
 *  - 回滚是写，受与正向写完全相同的确认门控（fail-closed 不破例，不变量 1 / NF-1.3）。
 *  - 还原目标取审计 before，当前值实时查 store，绝对设值（不脏还原，不变量 2 / NF-1.4）。
 *  - 每条回滚落地记 rolledback（before=回滚前当前值，after=还原值，NF-1.5）。
 *  - OperationLog 是唯一真相源，只读 / 追加，不建第二套撤销栈（不变量 5）。
 */

import type { ProductStore } from '../domain/productStore.js';
import type { OrderStore } from '../domain/orderStore.js';
import type { Product } from '../domain/product.js';
import type { OperationLog, OperationLogEntry } from '../logging/operationLog.js';
import {
  confirmOperation,
  confirmStrong,
  decoratePreviewWithRisk,
  askBatchChoice,
  type AskFn,
  type BatchChoice,
  type OperationPreview,
} from '../confirm/confirm.js';
import type { AgentUI } from './loop.js';
import type { RollbackResult, GateResult } from './types.js';
import type { Policy } from './policy.js';
import { gateDecision, escalate, type RiskThresholds } from './gate.js';
import { updatePriceTool } from '../tools/updatePrice.js';
import { updateStockTool } from '../tools/updateStock.js';
import { UnknownWriteError } from '../platform/writeOutcome.js';
import type { TraceSink } from '../trace/types.js';
import { NoopTraceSink } from '../trace/types.js';
import { TraceEmitter } from '../trace/emitter.js';

export interface RollbackDeps {
  store: ProductStore;
  /**
   * 订单适配边界（v0.3.2，MOAT / NF-1.2）：可选，仅用于判定订单域写条目的可逆性
   * （委托 store.isReversible?，适配器 = 真相源）。履约条目恒不可逆 → 回滚被安全拒绝，
   * 绝不构造逆向履约（fulfillmentCancel 是新写而非撤销，不变量 1）。不注入 = 订单条目
   * 按 fail-closed 偏严当不可逆兜底（NF-1.2）。商品回滚路径与此无关（不变量 3）。
   */
  orderStore?: OrderStore;
  log: OperationLog;
  ask: AskFn;
  ui: AgentUI;
  /**
   * 放行策略 + 风险阈值（v0.0.6，实现计划 §4.6）：回滚逆向写复用与正向写完全相同的
   * 一套定级 + 策略 + 硬门，不自建第二套（不变量 5 / NF-1.6）。
   */
  policy: Policy;
  thresholds: RiskThresholds;
  /**
   * 只读 trace 旁路（v0.1.0，实现计划 §4.5）：可选，不传 = NoopTraceSink（向后兼容 NF-7.3）。
   * 回滚汇总在 result 已定后旁路 emit rollback_summary，不参与回滚是否放行（不变量 1 / 3）。
   */
  trace?: TraceSink;
}

/** 字段快照（与 OperationLog before/after 结构一致）。 */
interface FieldSnapshot {
  price: number;
  stock: number;
}

/** 一条逆向写的落地计划（当前值 → 目标值 before）。 */
interface RollbackPlan {
  productId: string;
  /** 要还原的字段（由审计 before/after 差异决定）。 */
  field: 'price' | 'stock';
  /** 绝对设值目标 = 源操作的 before 字段值。 */
  targetValue: number;
  /** 回滚前实时查得的当前完整快照（作新审计的 before，NF-1.5）。 */
  currentSnapshot: FieldSnapshot;
  /** 源操作时间戳（写入新审计的 rawInstruction 供追溯）。 */
  sourceTimestamp: string;
  /** 当前值显示文案（NF-4.1）。 */
  currentDisplay: string;
  /** 目标值显示文案（NF-4.1）。 */
  targetDisplay: string;
  /** 复用确认门用的预览。 */
  preview: OperationPreview;
  /** 本条逆向写的分级裁决（v0.0.6，弹确认前计算，NF-1.6）。 */
  gate?: GateResult;
}

export class RollbackService {
  /** 只读 trace 发射器（v0.1.0）：恒非空，关闭 = NoopTraceSink。失败通知接 ui.onNotice。 */
  private readonly trace: TraceEmitter;

  /**
   * @param sessionStartIndex 本进程启动时审计中已有的 executed 写条数，
   *   'undo session' 只回滚此后产生的 executed 写（本进程范围，spec §6 定档）。
   */
  constructor(
    private readonly deps: RollbackDeps,
    private readonly sessionStartIndex: number,
  ) {
    this.trace = new TraceEmitter(
      deps.trace ?? new NoopTraceSink(),
      (msg) => deps.ui.onNotice(msg),
    );
  }

  /** undo / undo last：回滚最近一条 executed 写（NF-1.3 / 验收 5）。 */
  async rollbackLast(signal?: AbortSignal): Promise<RollbackResult> {
    const entry = await this.deps.log.lastExecutedWrite();
    if (!entry) {
      this.deps.ui.onNotice('Nothing to undo.'); // 验收 10
      return emptyResult();
    }
    return this.rollbackEntries([entry], signal);
  }

  /** undo session：回滚本进程产生的全部 executed 写，时间逆序（验收 8）。 */
  async rollbackSession(signal?: AbortSignal): Promise<RollbackResult> {
    const all = await this.deps.log.executedWrites();
    const entries = all.slice(this.sessionStartIndex); // 本进程范围
    if (entries.length === 0) {
      this.deps.ui.onNotice('Nothing to undo in this session.');
      return emptyResult();
    }
    return this.rollbackEntries([...entries].reverse(), signal); // 时间逆序（先撤最近）
  }

  /**
   * 回滚一批审计条目：构造逆向预览 → 复用确认门 → 串行逐条落地（允许部分成功）。
   */
  private async rollbackEntries(
    entries: OperationLogEntry[],
    signal?: AbortSignal,
  ): Promise<RollbackResult> {
    const { store, ui } = this.deps;
    const result = emptyResult();

    // 1) 为每条构造逆向写预览：当前值实时查 store，目标值取审计 before（NF-1.4）。
    const plans: RollbackPlan[] = [];
    for (const e of entries) {
      const args = e.toolCall.args as { productId?: string; orderId?: string };
      // ★ MOAT（不变量 1 / NF-1.2 / 验收 V-10）：订单域写（如履约）的可逆性由订单适配器判定
      //   （store.isReversible? = 真相源，v0.1.2 语义）。履约恒不可逆 → 回滚被安全拒绝：
      //   零逆向写、零平台副作用，仅记 refused。绝不构造逆向履约（fulfillmentCancel 是「新写」
      //   而非撤销，会再开一张履约单）。放在「缺 productId → 跳过」之前，使履约条目落到 refused
      //   而非泛化跳过。仅订单域条目（有 orderId 或名为 fulfill_order）走此判定，商品条目不受影响。
      if (args.orderId != null || e.toolCall.name === 'fulfill_order') {
        const os = this.deps.orderStore;
        // 委托适配器；无订单 store / 未实现 isReversible → fail-closed 当不可逆兜底（宁严勿松）。
        const reversible = os?.isReversible ? os.isReversible(e) : false;
        if (!reversible) {
          ui.onNotice(
            `Cannot undo order ${args.orderId ?? '(order)'}: fulfillment is irreversible on the platform.`,
          );
          await this.recordRollbackRefused(e, args.orderId ?? '(order)'); // 零变更快照
          result.skipped++; // refused 计入 skipped（不影响其余条，§2.4）
          continue; // ★ 绝不构造逆向履约
        }
      }
      // ★ MOAT（v0.5.1，不变量 1 / NF-1.3，任务 7）：create_product 条目恒不可逆（双重防线之一——
      //   isReversible(create) 恒 false 是另一层，此处是 rollback.ts 自身的拒绝分支）。该条目没有
      //   productId（工具 args 是 ProductDraft，不带 id）——若落到下方「缺 productId」分支会当作
      //   泛化跳过、不留 refused 审计。故单独判定、优先处理：记 refused + 提示，绝不构造逆向写
      //   （create 没有对应的删除语义可安全逆向，同履约不可逆的处理风格）。
      if (e.toolCall.name === 'create_product') {
        const reversible = this.isReversible(e); // 委托 store.isReversible（真相源，恒 false）
        if (!reversible) {
          const createdId = (e.after as { id?: string } | null)?.id;
          const current = createdId ? await store.get(createdId) : null;
          ui.onNotice(
            `Cannot undo product creation${createdId ? ` ${createdId}` : ''}: creating a product is irreversible on the platform.`,
          );
          await this.recordRollbackRefused(e, createdId ?? '(new product)', current ?? undefined);
          result.skipped++; // refused 计入 skipped（不影响其余条，§2.4）
          continue; // ★ 绝不构造逆向写（没有「撤销创建」的安全平台操作）
        }
        // 理论不可达（isReversible(create) 双重防线恒 false）；若未来放宽，落到下方通用逻辑兜底。
      }
      const productId = args.productId;
      if (!productId) {
        ui.onNotice('Skipped an entry: missing product id in audit record.');
        result.skipped++;
        continue;
      }
      const current = await store.get(productId); // 实时当前值，不取审计 after
      if (!current) {
        ui.onNotice(`Skipped ${productId}: product no longer exists.`); // 验收 8
        result.skipped++;
        continue;
      }
      if (!this.isReversible(e)) {
        // ★ v0.1.2：委托适配器判定（不再恒 true，§4.5 / §10-2）。不可逆 → 记 refused + 提示 + 跳过，
        //   绝不构造伪造逆向写写出错误状态（不变量 6 / NF-1.5 / NF-2.4）。
        ui.onNotice(
          `Cannot undo ${productId}: this operation is irreversible on the platform.`,
        );
        await this.recordRollbackRefused(e, productId, current);
        result.skipped++; // refused 计入 skipped（不影响其余条，§2.4）
        continue;
      }
      const plan = buildInversePlan(e, current);
      if (!plan) {
        // 审计 before/after 无可识别的字段变更（如旧的损坏记录）→ 跳过。
        ui.onNotice(`Skipped ${productId}: no reversible field change found.`);
        result.skipped++;
        continue;
      }
      // 逆向写也是写：对其求 gateDecision（复用同一定级 + 策略 + 硬门，不变量 5 / NF-1.6）。
      //   还原 price → 视作 update_price(newPrice=before)；还原 stock → update_stock(absolute, before)。
      const inverseTool = plan.field === 'price' ? updatePriceTool : updateStockTool;
      const inverseArgs =
        plan.field === 'price'
          ? { productId, newPrice: plan.targetValue }
          : { productId, mode: 'absolute', value: plan.targetValue };
      plan.gate = gateDecision(
        inverseTool,
        inverseArgs,
        current,
        this.deps.policy,
        this.deps.thresholds,
      );
      // 预览带风险标注（NF-4.1）；命中硬门追加 manual-required 说明。
      plan.preview = decoratePreviewWithRisk(
        plan.preview,
        plan.gate.effectiveRisk,
        plan.gate.sensitive,
      );
      plans.push(plan);
    }
    if (plans.length === 0) return this.finishRollback(result);

    // 批量整体强度 = 批内最高 effectiveRisk（宁严勿松，与正向写一致）。
    const batchRisk = plans.reduce<'low' | 'medium' | 'high'>(
      (m, p) => escalate(m, p.gate?.effectiveRisk ?? 'medium'),
      'low',
    );

    // 2) 复用既有确认门唯一通路（fail-closed 不破例，不变量 1 / NF-1.3）。
    //    单条退化为逐项裁决；多条走批量三态（汇总按 batchRisk 标注）。
    let choice: BatchChoice;
    if (plans.length === 1) {
      choice = 'review_each';
    } else {
      const summaryPreviews = plans.map((p) =>
        decoratePreviewWithRisk(p.preview, batchRisk, p.gate?.sensitive ?? false),
      );
      choice = await askBatchChoice(summaryPreviews, this.deps.ask);
    }

    if (choice === 'cancel') {
      // 整批取消：零变更，逐条记 cancelled（NF-1.3 / 验收 6）。
      for (const p of plans) {
        await this.recordRollbackCancelled(p);
        result.cancelled++;
      }
      return this.finishRollback(result);
    }

    // 3) 写严格串行逐条落地，独立确认 / 独立留痕 / 允许部分成功（NF-1.6 / §3.3）。
    for (const p of plans) {
      // 回滚同样可被中断（验收 9）：已落地保留、未落地记 cancelled。
      if (signal?.aborted) {
        await this.recordRollbackCancelled(p);
        result.cancelled++;
        continue;
      }
      // 按逆向写的分级裁决选确认强度（与正向写同一 switch，不旁路，NF-1.6）。
      const confirmed = await this.confirmRollbackByDecision(p, choice);
      if (!confirmed) {
        await this.recordRollbackCancelled(p);
        result.cancelled++;
        continue;
      }
      const outcome = await this.applyRollback(p);
      if (outcome === 'rolledback') result.rolledback++;
      else if (outcome === 'unknown') result.unknown++;
      else result.failed++;
    }
    return this.finishRollback(result);
  }

  /**
   * 收尾（v0.1.0，实现计划 §4.5）：在 result 计数已定后旁路 emit rollback_summary，
   * 再原样返回 result。emit 与回滚是否放行无因果（不变量 1 / 3）。
   */
  private finishRollback(result: RollbackResult): RollbackResult {
    this.trace.emit({
      type: 'rollback_summary',
      rolledback: result.rolledback,
      cancelled: result.cancelled,
      failed: result.failed,
      skipped: result.skipped,
    });
    return result;
  }

  /**
   * 按逆向写的分级裁决选确认强度（v0.0.6，实现计划 §4.6）。复用确认执行器，不替换（不变量 6）。
   * auto_approve → 直接放行；confirm → confirmOperation；double_confirm → +confirmStrong；deny → 拒绝。
   */
  private async confirmRollbackByDecision(
    p: RollbackPlan,
    choice: BatchChoice,
  ): Promise<boolean> {
    const { ask } = this.deps;
    const decision = p.gate?.decision ?? 'double_confirm'; // 无裁决 → fail-closed 偏严
    switch (decision) {
      case 'auto_approve':
        return true;
      case 'deny':
        return false;
      case 'confirm':
        if (choice === 'approve_all') return true;
        return confirmOperation(p.preview, ask);
      case 'double_confirm':
        if (choice === 'approve_all') return confirmStrong(p.preview, ask);
        return (
          (await confirmOperation(p.preview, ask)) && (await confirmStrong(p.preview, ask))
        );
      default:
        return false;
    }
  }

  /**
   * 落地一条逆向写：绝对设值还原 + 记 rolledback 审计（NF-1.5）。
   * 逆向写也是真实写——结果三态（rolledback / unknown / failed），不污染其余（NF-1.6 / §4.5）。
   * 返回三态之一。
   */
  private async applyRollback(
    p: RollbackPlan,
  ): Promise<'rolledback' | 'failed' | 'unknown'> {
    const { store, log, ui } = this.deps;
    try {
      const restored =
        p.field === 'price'
          ? await store.setPrice(p.productId, p.targetValue) // 绝对设值，绝不用 adjustStock（NF-1.4）
          : await store.setStock(p.productId, p.targetValue);
      ui.onToolResult(
        'rollback',
        `Reverted ${p.productId} ${p.field}: ${p.currentDisplay} -> ${p.targetDisplay}.`,
      ); // NF-4.1
      await log.append({
        timestamp: new Date().toISOString(),
        rawInstruction: `undo: revert operation at ${p.sourceTimestamp}`,
        toolCall: {
          name: p.field === 'price' ? 'update_price' : 'update_stock',
          args: { productId: p.productId },
        },
        before: p.currentSnapshot, // 回滚前实时查得的当前值（NF-1.5）
        after: snapshot(restored), // 还原后的实际值
        status: 'rolledback', // 新增状态
      });
      return 'rolledback';
    } catch (err) {
      // ★ v0.1.2：逆向写也是真实写——超时 / 网络断 → unknown（提示人工核对，不变量 3）。
      if (err instanceof UnknownWriteError) {
        ui.onToolResult(
          'rollback',
          `Undo for ${p.productId} may or may not have taken effect; verify on the platform.`,
        );
        await log.append({
          timestamp: new Date().toISOString(),
          rawInstruction: `undo: revert operation at ${p.sourceTimestamp}`,
          toolCall: {
            name: p.field === 'price' ? 'update_price' : 'update_stock',
            args: { productId: p.productId },
          },
          before: p.currentSnapshot,
          // after=还原目标值但标「未确认生效」（NF-1.6）。
          after: {
            ...(p.field === 'price'
              ? { price: p.targetValue, stock: p.currentSnapshot.stock }
              : { price: p.currentSnapshot.price, stock: p.targetValue }),
            unconfirmed: true,
          },
          status: 'unknown',
          error: err.message,
        });
        return 'unknown';
      }
      const msg = err instanceof Error ? err.message : String(err);
      ui.onToolResult('rollback', `Failed to revert ${p.productId}: ${msg}`);
      await log.append({
        timestamp: new Date().toISOString(),
        rawInstruction: `undo: revert operation at ${p.sourceTimestamp}`,
        toolCall: {
          name: p.field === 'price' ? 'update_price' : 'update_stock',
          args: { productId: p.productId },
        },
        before: p.currentSnapshot,
        after: p.currentSnapshot,
        status: 'failed',
        error: msg,
      });
      return 'failed';
    }
  }

  /**
   * 不可逆操作回滚被安全拒绝（v0.1.2，§4.5 / NF-1.5）：零逆向写、零平台副作用，仍记 refused 留痕。
   * before=回滚前实时查得的当前值，after 相同（零变更），便于事后追溯「为何这条没回滚」。
   */
  private async recordRollbackRefused(
    entry: OperationLogEntry,
    id: string,
    current?: Product,
  ): Promise<void> {
    const { log } = this.deps;
    // 商品域：before/after = 回滚前实时查得的当前值快照（零变更）。
    // 订单域（无 current Product）：before/after = 源条目 before（零变更快照，不伪造逆向写）。
    const snap: unknown = current ? snapshot(current) : (entry.before ?? null);
    // 商品条目留 productId；订单条目（无 current Product）留 orderId（不误标为 productId）。
    const args = current ? { productId: id } : { orderId: id };
    await log.append({
      timestamp: new Date().toISOString(),
      rawInstruction: `undo refused (irreversible): operation at ${entry.timestamp}`,
      toolCall: { name: entry.toolCall.name, args },
      before: snap,
      after: snap, // 零变更（不伪造逆向写，不变量 6）
      status: 'refused',
    });
  }

  /** 取消一条逆向写：零变更（NF-1.3），仍记 cancelled 留痕（NF-4.2）。 */
  private async recordRollbackCancelled(p: RollbackPlan): Promise<void> {
    const { ui, log } = this.deps;
    ui.onToolResult('rollback', `Cancelled undo for ${p.productId}; no changes made.`);
    await log.append({
      timestamp: new Date().toISOString(),
      rawInstruction: `undo: revert operation at ${p.sourceTimestamp}`,
      toolCall: {
        name: p.field === 'price' ? 'update_price' : 'update_stock',
        args: { productId: p.productId },
      },
      before: p.currentSnapshot,
      after: p.currentSnapshot,
      status: 'cancelled',
    });
  }

  /**
   * 可逆性判定（v0.1.2，§4.5）：委托 store（适配器最懂平台语义，真相源）。
   * store 未实现 isReversible?（如 MockProductStore）→ 恒可逆（向后兼容，不变量 7）。
   */
  private isReversible(entry: OperationLogEntry): boolean {
    const s = this.deps.store;
    return s.isReversible ? s.isReversible(entry) : true; // 可选方法，缺省可逆
  }
}

function emptyResult(): RollbackResult {
  return { rolledback: 0, cancelled: 0, failed: 0, unknown: 0, skipped: 0 };
}

function snapshot(p: Product): FieldSnapshot {
  return { price: p.price, stock: p.stock };
}

/**
 * 构造一条逆向写计划（纯函数，便于单测）：由审计 before/after 差异决定要还原的字段，
 * 目标值取 before（绝对设值），当前值取实时 store。无可识别字段变更返回 null。
 */
export function buildInversePlan(
  entry: OperationLogEntry,
  current: Product,
): RollbackPlan | null {
  const before = entry.before as Partial<FieldSnapshot> | null;
  const after = entry.after as Partial<FieldSnapshot> | null;
  if (!before || !after) return null;

  // 由差异决定字段：price 变了还原 price，stock 变了还原 stock（与工具名解耦，更鲁棒）。
  let field: 'price' | 'stock' | null = null;
  if (typeof before.price === 'number' && before.price !== after.price) {
    field = 'price';
  } else if (typeof before.stock === 'number' && before.stock !== after.stock) {
    field = 'stock';
  } else if (typeof before.price === 'number' && entry.toolCall.name === 'update_price') {
    // 兜底：值未变（no-op 写）但工具是改价 → 仍按 price 还原（当前=目标时用户可跳过）。
    field = 'price';
  } else if (typeof before.stock === 'number' && entry.toolCall.name === 'update_stock') {
    field = 'stock';
  }
  if (!field) return null;

  const targetValue = before[field] as number;
  const currentSnapshot = snapshot(current);

  const currentDisplay =
    field === 'price'
      ? `¥${current.price.toFixed(2)}`
      : `${current.stock} units`;
  const targetDisplay =
    field === 'price' ? `¥${targetValue.toFixed(2)}` : `${targetValue} units`;

  const preview: OperationPreview = {
    action: field === 'price' ? 'Undo price change' : 'Undo stock change',
    productId: current.id,
    productTitle: current.title,
    field: field === 'price' ? 'Price' : 'Stock',
    currentValue: currentDisplay, // 实时当前值（不取审计 after，NF-1.4）
    targetValue: targetDisplay, // 还原目标 = 审计 before
  };

  return {
    productId: current.id,
    field,
    targetValue,
    currentSnapshot,
    sourceTimestamp: entry.timestamp,
    currentDisplay,
    targetDisplay,
    preview,
  };
}
