import { OperationLog, type OperationLogEntry } from '../../logging/operationLog.js';
import type { ShopifyAdapter } from './adapter.js';
import type { ReconcileOutcome } from './reconcile.js';

/**
 * unknown 态对账接线（v0.3.0，§4.4）—— 全收在装配层，内核 / loop / 写路径零改动（NF-7.3）。
 *
 * 内核 loop.performWrite 命中 unknown 时 append 一条 status:'unknown' 条目；本包装器拦截该 append，
 * 把（id / before / attemptedAfter / unknownAt）排入 ShopifyAdapter 的进程内待对账队列——
 * 下次读同 id 时由适配器 get/list 内部消化（NF-7.3：内核 executeRead 一字不改）。
 *
 * 对账收敛后由适配器 appendReconcile 回调追加一条 status:'reconciled' 条目（append-only，
 * 不 in-place 改原条目，守审计不可篡改 + v0.0.5 回滚真相源，§4.4 / 说明②）。
 *
 * 本接线只做「读 unknown 条目 → 排队」与「append reconciled 条目」——绝不发起任何写（不变量 1 / NF-1.2）。
 */
export class ReconcilingOperationLog extends OperationLog {
  private adapter: ShopifyAdapter | null = null;

  constructor(filePath: string) {
    super(filePath);
  }

  /** 接线适配器（装配期调用一次；缺省 → 退化为普通 OperationLog，向后兼容 Mock / 无凭证）。 */
  attachAdapter(adapter: ShopifyAdapter): void {
    this.adapter = adapter;
  }

  override async append(entry: OperationLogEntry): Promise<void> {
    await super.append(entry); // 先落盘（append-only 不变）
    if (entry.status !== 'unknown' || !this.adapter) return;
    // 写命中 unknown 且能自动对账（改价 / 改库存：有 productId 可回读 + price/stock 快照）→ 排队。
    //   只读队列操作，绝不发写（不变量 1 / NF-1.2）；下次读同 id 时由适配器消化。
    const id = extractProductId(entry.toolCall?.args);
    const before = extractSnapshot(entry.before);
    const attemptedAfter = extractSnapshot(entry.after);
    if (id && before && attemptedAfter) {
      this.adapter.enqueueReconcile({ id, before, attemptedAfter, unknownAt: entry.timestamp });
      return;
    }
    // ★ bug 修（绝不静默丢弃）：无自动对账锚点的 unknown——典型是 create（工具 args 是 ProductDraft，
    //   无 productId 可回读；写前快照是 {entity:'none'} 而非 price/stock）——排不进对账队列。旧代码
    //   在此静默 fall-through，使该「永不自愈」的 unknown 与「下次读即自愈」的改价 unknown 不可区分。
    //   现改为经对账通路补一条 reconciledStatus:'unknown' 留痕（= 已识别、结论仍未知、需人工核对），
    //   守「安全降级必须可区分」。真正的 create 对账锚点机制（幂等键 / SKU 回查）留后续版本（护城河档）。
    await this.appendReconcile({ reconciledOf: entry.timestamp, status: 'unknown' });
  }

  /** 供适配器对账收敛后追加 reconciliation 条目（append-only 留痕，§4.4）。 */
  async appendReconcile(info: { reconciledOf: string; status: ReconcileOutcome }): Promise<void> {
    const now = new Date().toISOString();
    await super.append({
      timestamp: now,
      rawInstruction: '', // 对账非用户指令触发
      toolCall: { name: 'reconcile', args: { reconciledOf: info.reconciledOf } },
      before: null,
      after: null,
      status: 'reconciled',
      reconciledOf: info.reconciledOf,
      reconciledAt: now,
      reconciledStatus: info.status, // 'executed' | 'failed' | 'unknown'
    });
  }
}

function extractProductId(args: unknown): string | null {
  if (args == null || typeof args !== 'object') return null;
  const id = (args as Record<string, unknown>).productId;
  return typeof id === 'string' && id !== '' ? id : null;
}

function extractSnapshot(v: unknown): { price: number; stock: number } | null {
  if (v == null || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o.price !== 'number' || typeof o.stock !== 'number') return null;
  return { price: o.price, stock: o.stock };
}
