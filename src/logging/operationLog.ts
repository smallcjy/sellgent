import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { RiskLevel, Decision } from '../agent/types.js';
import {
  GovernanceLineage,
  classifyTerminalAppendFailure,
  type ActionAttempt,
  type ActionIntent,
  type GovernanceLineageRefs,
  type GovernedTerminal,
  type GovernedTerminalOutcome,
  type StagedLineageCommit,
  type VerificationEvidence,
} from '../governance/lineage.js';

/**
 * 写操作的结果状态。
 * - rolledback：一条逆向写落地的留痕——before=回滚前实时查得的当前值，
 *   after=还原到的（源操作的）before 值。
 * - unknown：真实写未知态（超时 / 网络断）——写已发出但响应未达，可能已生效。
 *   before=写前真实平台值，after={ ...目标值, unconfirmed: true }，error 记脱敏 reason。
 *   绝不进可回滚集（不能对「可能没生效」的写做逆向写）。
 * - refused：不可逆操作的回滚被安全拒绝——零逆向写、零平台副作用。同样不进可回滚集。
 */
export type OperationStatus =
  | 'executed'
  | 'cancelled'
  | 'failed'
  | 'rolledback'
  | 'unknown'
  | 'refused'
  | 'reconciled';

export interface ActionSource {
  kind: 'conversation' | 'skill' | 'authoring_validation';
  goalDigest: string;
  candidateId?: string;
  candidateRevision?: number;
}

interface WriteOperationFields {
  recordType?: 'write_operation';
  actionId?: string;
  runId?: string;
  source?: ActionSource;
}

export interface BrowserControlLogEntry {
  recordType: 'browser_control';
  timestamp: string;
  eventId: string;
  sessionId: string;
  runId?: string;
  generation: number;
  actor: 'agent' | 'human' | 'system';
  event: string;
  fromState?: string;
  toState?: string;
  reason?: string;
  page?: { originDigest: string; pathDigest: string; signalKinds: string[] };
  /** Write-only fields are absent for browser control records. */
  status?: OperationStatus;
  toolCall?: { name: string; args: unknown };
  before?: unknown;
  after?: unknown;
}

/** 一条操作日志记录。绝不含凭证。 */
export interface OperationLogEntry extends WriteOperationFields {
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
   * 本次写的有效风险等级，可选字段。向后兼容：旧记录无此字段仍可读。
   */
  risk?: RiskLevel;
  /**
   * 本次写的策略裁决结果，可选字段。便于事后追溯按什么强度放行。
   */
  decision?: Decision;
  /**
   * 对账条目：本条 status==='reconciled' 时，指向被对账的原 unknown 条目 timestamp。
   * 据此 load 侧计算原条目的最终态（不 in-place 改原条目，守 append-only 审计不可篡改）。
   */
  reconciledOf?: string;
  /** 对账发生时间。仅 status==='reconciled' 条目有。 */
  reconciledAt?: string;
  /**
   * 对账收敛后的实际态（executed/failed/unknown）。仅 status==='reconciled' 条目有；
   * load / executedWrites 据此覆盖原 unknown 条目的最终态。
   */
  reconciledStatus?: OperationStatus;
}

export type SkillAuthoringEventName =
  | 'started' | 'goal_summary_recorded' | 'clarification_requested'
  | 'preview_presented' | 'preview_approved' | 'preview_rejected' | 'preview_cancelled'
  | 'validation_started' | 'validation_succeeded' | 'validation_failed'
  | 'target_approved' | 'target_rejected' | 'target_stale'
  | 'save_approved' | 'save_rejected' | 'save_cancelled' | 'name_conflict'
  | 'persisted' | 'persist_failed' | 'cancelled';

export interface SafeGoalSummary {
  objective: string;
  pageScope?: string;
  constraintLabels: string[];
}

export interface SkillAuthoringLogEntry {
  recordType: 'skill_authoring';
  timestamp: string;
  eventId: string;
  authoringId: string;
  candidateId?: string;
  candidateRevision?: number;
  validationRunId?: string;
  actionId?: string;
  targetReviewId?: string;
  saveDecisionId?: string;
  actor: 'user' | 'agent' | 'system';
  event: SkillAuthoringEventName;
  reason?: string;
  safeSummary?: {
    goalDigest?: string;
    safeGoalSummary?: SafeGoalSummary;
    pageDigest?: string;
    fieldNames?: string[];
    counts?: Record<string, number>;
  };
  /** Absent for authoring records; retained to keep generic log readers compatible. */
  status?: OperationStatus;
  after?: unknown;
}

export type GovernanceOperationRecord = (ActionIntent | ActionAttempt | VerificationEvidence | GovernedTerminal) & {
  /** Absent on typed governance records; retained for compatibility with generic log readers. */
  status?: OperationStatus;
  after?: unknown;
};
export type OperationLogRecord = OperationLogEntry | BrowserControlLogEntry | SkillAuthoringLogEntry | GovernanceOperationRecord;

export type ActionIntentAppendResult =
  | { readonly ok: true; readonly intent: ActionIntent }
  | { readonly ok: false; readonly reasonCode: 'intent_append_failed' };

export type GovernedCloseResult =
  | { readonly ok: true; readonly outcome: GovernedTerminalOutcome; readonly terminal: GovernedTerminal }
  | { readonly ok: false; readonly outcome: GovernedTerminalOutcome; readonly reasonCode: 'audit_terminal_append_failed' | 'control_state_invalid' };

export interface AppendActionIntentInput {
  readonly intentId: string;
  readonly actionId: string;
  readonly taskId: string;
  readonly bindingDigest: string;
  readonly lineage: GovernanceLineageRefs;
  readonly reasonCode: string;
  readonly safeSummary: string;
}

/** Durable adapter for the pre-side-effect intent barrier and staged terminal records. */
export class GovernedOperationLedger {
  constructor(private readonly log: OperationLog, private readonly lineage: GovernanceLineage = new GovernanceLineage()) {}

  async appendActionIntent(input: AppendActionIntentInput): Promise<ActionIntentAppendResult> {
    const intent: ActionIntent = Object.freeze({ recordType: 'action_intent', ...input });
    try {
      // Durable intent precedes in-memory publication: append failure leaves no callable prerequisite.
      await this.log.append(intent);
      this.lineage.append(intent);
      return { ok: true, intent };
    } catch {
      return { ok: false, reasonCode: 'intent_append_failed' };
    }
  }

  stageComplete(intent: ActionIntent, attempt: ActionAttempt, evidence: VerificationEvidence, outcome: GovernedTerminalOutcome): StagedLineageCommit {
    return this.lineage.stageComplete(intent, attempt, evidence, outcome);
  }

  async appendStaged(staged: StagedLineageCommit): Promise<GovernedCloseResult> {
    try {
      await this.log.append(staged.attempt);
      await this.log.append(staged.evidence);
      await this.log.append(staged.terminal);
      this.lineage.commitStaged(staged);
      return { ok: true, outcome: staged.terminal.outcome, terminal: staged.terminal };
    } catch {
      this.lineage.discardStagedAndMarkControlInvalid(staged.intent.intentId);
      const outcome = classifyTerminalAppendFailure(staged.attempt);
      return { ok: false, outcome, reasonCode: outcome.status === 'unknown' ? 'audit_terminal_append_failed' : 'control_state_invalid' };
    }
  }

  incompleteIntentIds(): readonly string[] { return this.lineage.incompleteIntentIds(); }
  explainValue(intentId: string): readonly string[] { return this.lineage.explainValue(intentId); }
  explainWrite(intentId: string): readonly string[] { return this.lineage.explainWrite(intentId); }
}


/**
 * 操作日志 —— 写类操作 append JSONL。
 * 单 append、人类可读、进程退出后仍在。
 */
export class OperationLog {
  constructor(private readonly filePath: string) {}

  async append(entry: OperationLogRecord): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    await appendFile(this.filePath, JSON.stringify(entry) + '\n', 'utf-8');
  }

  /**
   * 读全量记录（回滚真相源的读侧）。
   * 逐行 JSON.parse、坏行 / 半截尾行跳过（仿 JsonlSessionStore.load 容错）；
   * 文件缺失返回 []。读同一份 JSONL，不新建独立读取器类。
   */
  async load(): Promise<OperationLogRecord[]> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf-8');
    } catch {
      return [];
    }
    const out: OperationLogRecord[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as OperationLogRecord;
        out.push(
          'recordType' in parsed && (
            parsed.recordType === 'browser_control'
            || parsed.recordType === 'skill_authoring'
            || parsed.recordType === 'action_intent'
            || parsed.recordType === 'action_attempt'
            || parsed.recordType === 'verification_evidence'
            || parsed.recordType === 'governed_terminal'
          )
            ? parsed
            : { ...parsed, recordType: 'write_operation' } as OperationLogEntry,
        );
      } catch {
        /* 坏行跳过 */
      }
    }
    return out;
  }

  /**
   * 全部最终态为 'executed' 的写记录，按时间顺序（回滚 session 用）。
   *
   * 据对账条目（status==='reconciled' + reconciledOf）修正原 unknown 条目的最终态——
   * 原 unknown 被对账为 executed 才计入；被对账为 failed 则排除。对账条目本身不算独立写。
   * 守 append-only：不 in-place 改原条目，最终态在读侧据 reconciledOf 计算。
   */
  async executedWrites(): Promise<OperationLogEntry[]> {
    const all = await this.load();
    const writes = all.filter((entry): entry is OperationLogEntry => entry.recordType === 'write_operation');
    const reconciledTo = new Map<string, OperationStatus>(); // 原条目 ts → 对账后态
    for (const e of writes) {
      if (e.status === 'reconciled' && e.reconciledOf)
        reconciledTo.set(e.reconciledOf, e.reconciledStatus ?? 'unknown');
    }
    return writes.filter((e) => {
      if (e.status === 'reconciled') return false; // 对账条目本身不算独立写
      const finalStatus = reconciledTo.get(e.timestamp) ?? e.status; // 被对账则取对账后态
      return finalStatus === 'executed';
    });
  }

  /** 最近一条 status:'executed' 写（回滚 last 用）；无则 null。 */
  async lastExecutedWrite(): Promise<OperationLogEntry | null> {
    const w = await this.executedWrites();
    return w.length ? w[w.length - 1] : null;
  }
}
