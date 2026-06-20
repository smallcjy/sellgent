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
import type { Product } from '../domain/product.js';
import type { OperationLog, OperationLogEntry } from '../logging/operationLog.js';
import {
  confirmOperation,
  askBatchChoice,
  type AskFn,
  type BatchChoice,
  type OperationPreview,
} from '../confirm/confirm.js';
import type { AgentUI } from './loop.js';
import type { RollbackResult } from './types.js';

export interface RollbackDeps {
  store: ProductStore;
  log: OperationLog;
  ask: AskFn;
  ui: AgentUI;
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
}

export class RollbackService {
  /**
   * @param sessionStartIndex 本进程启动时审计中已有的 executed 写条数，
   *   'undo session' 只回滚此后产生的 executed 写（本进程范围，spec §6 定档）。
   */
  constructor(
    private readonly deps: RollbackDeps,
    private readonly sessionStartIndex: number,
  ) {}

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
      const productId = (e.toolCall.args as { productId?: string })?.productId;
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
      if (!isReversible(e)) {
        // §3.2 预留：本版 Mock 改价 / 改库存恒可逆，isReversible 恒 true。
        ui.onNotice(`Refused ${productId}: operation is not reversible.`);
        result.skipped++;
        continue;
      }
      const plan = buildInversePlan(e, current);
      if (!plan) {
        // 审计 before/after 无可识别的字段变更（如旧的损坏记录）→ 跳过。
        ui.onNotice(`Skipped ${productId}: no reversible field change found.`);
        result.skipped++;
        continue;
      }
      plans.push(plan);
    }
    if (plans.length === 0) return result;

    // 2) 复用既有确认门唯一通路（fail-closed 不破例，不变量 1 / NF-1.3）。
    const previews = plans.map((p) => p.preview);
    const choice: BatchChoice =
      plans.length === 1
        ? (await confirmOperation(previews[0], this.deps.ask))
          ? 'approve_all'
          : 'cancel'
        : await askBatchChoice(previews, this.deps.ask);

    if (choice === 'cancel') {
      // 整批取消：零变更，逐条记 cancelled（NF-1.3 / 验收 6）。
      for (const p of plans) {
        await this.recordRollbackCancelled(p);
        result.cancelled++;
      }
      return result;
    }

    // 3) 写严格串行逐条落地，独立确认 / 独立留痕 / 允许部分成功（NF-1.6 / §3.3）。
    for (const p of plans) {
      // 回滚同样可被中断（验收 9）：已落地保留、未落地记 cancelled。
      if (signal?.aborted) {
        await this.recordRollbackCancelled(p);
        result.cancelled++;
        continue;
      }
      let confirmed = true;
      if (choice === 'review_each') {
        confirmed = await confirmOperation(p.preview, this.deps.ask);
      }
      if (!confirmed) {
        await this.recordRollbackCancelled(p);
        result.cancelled++;
        continue;
      }
      const ok = await this.applyRollback(p);
      if (ok) result.rolledback++;
      else result.failed++;
    }
    return result;
  }

  /**
   * 落地一条逆向写：绝对设值还原 + 记 rolledback 审计（NF-1.5）。
   * 失败记 failed，不污染其余（NF-1.6）。返回是否成功。
   */
  private async applyRollback(p: RollbackPlan): Promise<boolean> {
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
      return true;
    } catch (err) {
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
      return false;
    }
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
}

function emptyResult(): RollbackResult {
  return { rolledback: 0, cancelled: 0, failed: 0, skipped: 0 };
}

function snapshot(p: Product): FieldSnapshot {
  return { price: p.price, stock: p.stock };
}

/**
 * 可逆性判定（§3.2 预留）。本版 Mock 改价 / 改库存恒可逆；
 * 接口语义为未来 ERP 预留（如已发货订单不可逆）。本版恒返回 true。
 */
export function isReversible(_entry: OperationLogEntry): boolean {
  return true;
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
