import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** Gate 为操作判定的风险级别。 */
export type RiskLevel = 'low' | 'medium' | 'high';

/** Gate 在执行前要求的确认强度。 */
export type Decision = 'auto_approve' | 'confirm' | 'double_confirm' | 'deny';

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
  /** Durable Action 终态记录使用由 Action ID 派生的稳定事件 ID。 */
  eventId?: string;
  /** 新 Action 审计记录绑定追加时仍有效的 Run generation。 */
  fence?: { kind: 'run_generation'; generation: number };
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
  /** 浏览器控制记录不包含仅写操作使用的字段。 */
  status?: OperationStatus;
  toolCall?: { name: string; args: unknown };
  before?: unknown;
  after?: unknown;
}

/**
 * UNKNOWN Action 的效果对账审计。
 *
 * @remarks
 * 该记录只证明实时页面符合持久化契约的一侧；它不把页面状态归因给中断前的执行
 * 进程，也不包含原值、目标值、浏览器 ref 或审批凭证。
 */
export interface ActionReconciliationLogEntry {
  recordType: 'action_reconciliation';
  /** 由 Action ID 派生的稳定事件 ID，供崩溃后的重复投影检测。 */
  eventId: string;
  timestamp: string;
  runId: string;
  actionId: string;
  /** 审计追加时由 RunStore 持有并冻结的恢复 generation。 */
  fence: { kind: 'run_generation'; generation: number };
  actor: 'system';
  actionVerb: string;
  reconciliationKind:
    | 'fill_value'
    | 'value_equals'
    | 'checked_equals'
    | 'expanded_equals'
    | 'url_equals'
    | 'capability_manifest';
  /** Action 语义绑定摘要；旧 fill 对账记录为兼容历史数据可缺失。 */
  intentDigest?: string;
  pageDigest: string;
  result: 'effect_verified' | 'effect_absent';
  /** 页面匹配不能证明是哪一个执行者造成了该效果。 */
  executionAttribution: 'unknown';
  verification: {
    checked: true;
    ok: boolean;
    source: 'live_page';
    basis: 'expected_after' | 'expected_before';
  };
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
   * 这一次写是怎么被放行的。可选字段，向后兼容：旧记录无此字段仍可读。
   *
   * 权限分级让「谁批的」有了两个可能答案 —— 人按了卡片，还是级别让它直接过。
   * 这个区别只在这里留下痕迹：`decision` 只说了强度，说不出当时的级别是什么。
   * 事后回读 config 会读到「现在的级别」而不是「当时的级别」，所以由闸门在签发
   * 凭据时就把它钉住，审计只做拷贝。
   */
  approval?: {
    /** 'human' = 人答了卡片；'auto' = 当时的级别让它免确认。 */
    mode: 'human' | 'auto';
    /** 执行时生效的权限级别。 */
    permissionLevel: 'default' | 'accept-writes' | 'full-access';
    /** 闸门问之前判的档。 */
    sensitivity: 'ordinary' | 'sensitive';
    /**
     * 凭据是否把目标所在的表格列一起绑住了。
     *
     * 只在真绑住时出现。缺席意味着「这一格没有列可绑」——绝大多数页面不是表格——
     * 而不是「跳过了检查」。价格表里每一格的 role+name 都是 `textbox "请输入"`，
     * 单靠身份绑不出区别；列是唯一能分开它们的东西。
     */
    columnVerified?: true;
    /** 为什么算敏感。ordinary 时无。 */
    sensitivityReason?: 'payment' | 'deletion' | 'credential' | 'session-identity';
    /** 对应 Run State 中不可变的人类审批决定。 */
    reference?: { requestId: string; decidedAt: string };
  };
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
  /**
   * 动作后的核查结果。可选字段，向后兼容：旧记录无此字段仍可读。
   *
   * `status: 'executed'` 只说明命令被接受了，不说明页面变成了批准的样子——
   * 只读字段会回答「✓ Done」然后保持原值。这一段记的是事后看页面得到的事实，
   * 也是 §5 那份可读快照最后一行 `verify` 的来源。
   *
   * 缺失有两种含义，不可混淆：读操作本来无需核查；写操作探查不可用时是
   * 「未核实」而非「失败」。后者记 `checked: false`。
   */
  verification?: {
    /** 是否真的看过页面。false = 探查跑不了，不是失败。 */
    checked: boolean;
    /** 核查通过。checked=false 时无意义。 */
    ok?: boolean;
    /** 四类失败之一。仅 ok=false 时有。 */
    failure?: 'perception' | 'location' | 'execution' | 'intent';
    /** 事后页面上观察到的事实，人类可读。 */
    observed?: string;
  };
  /**
   * 这次操作发生时，本轮已经读进上下文的知识文档名。
   *
   * 归因用。改错价的时候，「文档写错了」和「模型算错了」在审计里长得一模一样 ——
   * 除非记下当时手里有哪几份文档。缺失表示这一轮没读过任何知识文档。
   */
  knowledgeUsed?: readonly string[];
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
  /** authoring 记录中可缺失；保留字段以兼容通用日志读取器。 */
  status?: OperationStatus;
  after?: unknown;
}

export type OperationLogRecord =
  | OperationLogEntry
  | BrowserControlLogEntry
  | ActionReconciliationLogEntry
  | SkillAuthoringLogEntry;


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
   * 文件缺失或暂时不可读时返回 []。需要区分两者的恢复路径必须调用 loadRequired。
   */
  async load(): Promise<OperationLogRecord[]> {
    try {
      return await this.loadRequired();
    } catch {
      return [];
    }
  }

  /**
   * 为恢复决策读取全量记录；文件不存在视为空，其他 I/O 错误向上传播。
   *
   * @remarks UNKNOWN Action 不得把“审计暂时读不了”误判成“审计确定缺失”。
   */
  async loadRequired(): Promise<OperationLogRecord[]> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf-8');
    } catch (error) {
      if (isMissingFile(error)) return [];
      throw error;
    }
    return parseRecords(raw);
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
    const reconciledTo = new Map<string, OperationStatus>();
    for (const e of writes) {
      if (e.status === 'reconciled' && e.reconciledOf)
        reconciledTo.set(e.reconciledOf, e.reconciledStatus ?? 'unknown');
    }
    return writes.filter((e) => {
      if (e.status === 'reconciled') return false;
      const finalStatus = reconciledTo.get(e.timestamp) ?? e.status;
      return finalStatus === 'executed';
    });
  }

  /** 最近一条 status:'executed' 写（回滚 last 用）；无则 null。 */
  async lastExecutedWrite(): Promise<OperationLogEntry | null> {
    const w = await this.executedWrites();
    return w.length ? w[w.length - 1] : null;
  }
}

function parseRecords(raw: string): OperationLogRecord[] {
  const out: OperationLogRecord[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as OperationLogRecord;
      out.push(
        'recordType' in parsed && (
          parsed.recordType === 'browser_control'
          || parsed.recordType === 'action_reconciliation'
          || parsed.recordType === 'skill_authoring'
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

function isMissingFile(error: unknown): boolean {
  return error instanceof Error
    && 'code' in error
    && error.code === 'ENOENT';
}
