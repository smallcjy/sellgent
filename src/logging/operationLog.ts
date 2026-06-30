import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { RiskLevel, Decision } from '../agent/types.js';

/**
 * 写操作的结果状态（NF-4.2）。
 * - rolledback（v0.0.5）：一条逆向写落地的留痕——before=回滚前实时查得的当前值，
 *   after=还原到的（源操作的）before 值（NF-1.5，实现计划 §4.4）。
 * - unknown（v0.1.2）：真实写未知态（超时 / 网络断）——写已发出但响应未达，可能已生效。
 *   before=写前真实平台值，after={ ...目标值, unconfirmed: true }，error 记脱敏 reason
 *   （NF-1.4，v0.1.2 实现计划 §4.4 / §4.7）。绝不进可回滚集（不能对「可能没生效」的写做逆向写）。
 * - refused（v0.1.2）：不可逆操作的回滚被安全拒绝——零逆向写、零平台副作用
 *   （NF-1.5，v0.1.2 实现计划 §4.5）。同样不进可回滚集。
 */
export type OperationStatus =
  | 'executed'
  | 'cancelled'
  | 'failed'
  | 'rolledback'
  | 'unknown'
  | 'refused'
  | 'reconciled';

/** 一条操作日志记录。绝不含凭证（NF-3.1）。 */
export interface OperationLogEntry {
  timestamp: string;
  /** 触发本次操作的原始自然语言指令。 */
  rawInstruction: string;
  /** 解析出的工具调用。 */
  toolCall: { name: string; args: unknown };
  /** 操作前的值快照。 */
  before: unknown;
  /** 操作后的值快照（取消 / 失败时可与 before 相同或省略）。 */
  after: unknown;
  status: OperationStatus;
  /** 失败时的错误信息。 */
  error?: string;
  /**
   * 本次写的有效风险等级（v0.0.6 可选，NF-4.2）。向后兼容：旧记录无此字段仍可读。
   */
  risk?: RiskLevel;
  /**
   * 本次写的策略裁决结果（v0.0.6 可选，NF-4.2）。便于事后追溯按什么强度放行。
   */
  decision?: Decision;
  /**
   * 对账条目（v0.3.0，§4.4）：本条 status==='reconciled' 时，指向被对账的原 unknown 条目 timestamp。
   * 据此 load 侧计算原条目的最终态（不 in-place 改原条目，守 append-only 审计不可篡改）。
   */
  reconciledOf?: string;
  /** 对账发生时间（v0.3.0）。仅 status==='reconciled' 条目有。 */
  reconciledAt?: string;
  /**
   * 对账收敛后的实际态（executed/failed/unknown）（v0.3.0）。仅 status==='reconciled' 条目有；
   * load / executedWrites 据此覆盖原 unknown 条目的最终态。
   */
  reconciledStatus?: OperationStatus;
}

/**
 * 操作日志 —— 写类操作 append JSONL（NF-4.2）。
 * 单 append、人类可读、进程退出后仍在。
 */
export class OperationLog {
  constructor(private readonly filePath: string) {}

  async append(entry: OperationLogEntry): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    await appendFile(this.filePath, JSON.stringify(entry) + '\n', 'utf-8');
  }

  /**
   * 读全量记录（v0.0.5，回滚真相源的读侧；实现计划 §4.4）。
   * 逐行 JSON.parse、坏行 / 半截尾行跳过（仿 v0.0.4 JsonlSessionStore.load 容错）；
   * 文件缺失返回 []。读同一份 JSONL，不新建独立读取器类（边界文档 §5）。
   */
  async load(): Promise<OperationLogEntry[]> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf-8');
    } catch {
      return [];
    }
    const out: OperationLogEntry[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as OperationLogEntry);
      } catch {
        /* 坏行跳过 */
      }
    }
    return out;
  }

  /**
   * 全部最终态为 'executed' 的写记录，按时间顺序（回滚 session 用，NF-1.4）。
   *
   * v0.3.0：据对账条目（status==='reconciled' + reconciledOf）修正原 unknown 条目的最终态——
   * 原 unknown 被对账为 executed 才计入；被对账为 failed 则排除。对账条目本身不算独立写。
   * 守 append-only：不 in-place 改原条目，最终态在读侧据 reconciledOf 计算（§4.4 / 说明②）。
   */
  async executedWrites(): Promise<OperationLogEntry[]> {
    const all = await this.load();
    const reconciledTo = new Map<string, OperationStatus>(); // 原条目 ts → 对账后态
    for (const e of all) {
      if (e.status === 'reconciled' && e.reconciledOf)
        reconciledTo.set(e.reconciledOf, e.reconciledStatus ?? 'unknown');
    }
    return all.filter((e) => {
      if (e.status === 'reconciled') return false; // 对账条目本身不算独立写
      const finalStatus = reconciledTo.get(e.timestamp) ?? e.status; // 被对账则取对账后态
      return finalStatus === 'executed';
    });
  }

  /** 最近一条 status:'executed' 写（回滚 last 用）；无则 null（验收 10）。 */
  async lastExecutedWrite(): Promise<OperationLogEntry | null> {
    const w = await this.executedWrites();
    return w.length ? w[w.length - 1] : null;
  }
}
