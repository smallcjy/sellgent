import type {
  ActionReconciliationLogEntry,
  OperationLogEntry,
  OperationLogRecord,
} from '../../runtime/logging/operationLog.js';
import { isReconcilableEffect } from './effectContract.js';
import type { DurableAction, FencedRunClaim } from '../session/sessionStore.js';

type ActionAuditLog = {
  append(entry: OperationLogRecord): Promise<void>;
  loadRequired(): Promise<OperationLogRecord[]>;
};

/** Action 恢复时可接受的互斥审计事实。 */
export type ActionAuditEvidence =
  | { kind: 'missing' }
  | { kind: 'verified_execution' }
  | { kind: 'verified_failure' }
  | { kind: 'verified_reconciliation' }
  | { kind: 'conflict'; reason: string }
  | { kind: 'unavailable'; reason: string };

/** Completion Gate 对一个 terminal Action 可接受或拒绝的完整审计分类。 */
export type CompletionActionAuditEvidence =
  | { kind: 'missing' }
  | { kind: 'verified_execution' }
  | { kind: 'verified_failure' }
  | { kind: 'verified_cancellation' }
  | { kind: 'verified_reconciliation' }
  | { kind: 'conflict'; reason: string }
  | { kind: 'unavailable'; reason: string };

/** 对账审计的持久化结果；持久层故障与证据冲突必须由上层分别处理。 */
export type ReconciliationAuditCommit =
  | {
      ok: true;
      evidence: Extract<ActionAuditEvidence, {
        kind: 'verified_execution' | 'verified_failure' | 'verified_reconciliation';
      }>;
      appended: boolean;
    }
  | { ok: false; kind: 'conflict' | 'persistence'; reason: string };

/**
 * Action 审计的读写边界。
 *
 * @remarks
 * 原执行审计和效果对账审计是互斥的终态证据。稳定 event ID 让新 owner 在
 * “审计已追加、Run checkpoint 未提交”的崩溃后复用原记录；追加方法只接受
 * FencedRunClaim，旧 generation 无法产生记录。任何重复或冲突记录都返回 conflict。
 */
export class ActionAudit {
  constructor(private readonly log: ActionAuditLog) {}

  /** 分类与当前 durable Action 绑定的完整审计证据。 */
  async inspect(runId: string, action: DurableAction): Promise<ActionAuditEvidence> {
    let records: OperationLogRecord[];
    try {
      records = await this.log.loadRequired();
    } catch {
      return {
        kind: 'unavailable',
        reason: 'The durable audit log could not be read for action recovery.',
      };
    }
    const execution = records.filter((entry): entry is OperationLogEntry => (
      entry.recordType === 'write_operation'
      && entry.runId === runId
      && entry.actionId === action.id
    ));
    const expectedEventId = reconciliationEventId(action.id);
    const reconciliation = records.filter((entry): entry is ActionReconciliationLogEntry => (
      entry.recordType === 'action_reconciliation'
      && (
        (entry.runId === runId && entry.actionId === action.id)
        || entry.eventId === expectedEventId
      )
    ));

    if (execution.length > 1 || reconciliation.length > 1) {
      return conflict('More than one terminal audit record exists for the interrupted write.');
    }
    if (execution.length === 1 && reconciliation.length === 1) {
      return conflict('Execution and reconciliation audits both claim the interrupted write.');
    }
    if (execution.length === 1) {
      return executionEvidence(execution[0]!, action)
        ?? conflict('The execution audit does not prove a terminal verified outcome.');
    }
    if (reconciliation.length === 1) {
      return reconciliationEvidence(
        reconciliation[0]!,
        expectedEventId,
        runId,
        action,
      )
        ?? conflict('The reconciliation audit is not valid for this interrupted write.');
    }
    return { kind: 'missing' };
  }

  /**
   * 一次读取审计日志并分类一组 terminal Action，供 Completion Gate 做最终一致性检查。
   *
   * @remarks
   * 与恢复检查不同，完成检查必须区分“写成功”“写失败”和“执行前取消”；否则一个存在、
   * 但与 Run State 终态矛盾的记录会被误当成有效审计。返回值按稳定 action ID 索引。
   */
  async inspectForCompletion(
    runId: string,
    actions: readonly DurableAction[],
  ): Promise<Record<string, CompletionActionAuditEvidence>> {
    let records: OperationLogRecord[];
    try {
      records = await this.log.loadRequired();
    } catch {
      return Object.fromEntries(actions.map((action) => [
        action.id,
        {
          kind: 'unavailable',
          reason: 'The durable audit log could not be read for completion checking.',
        },
      ]));
    }
    return Object.fromEntries(actions.map((action) => [
      action.id,
      completionEvidence(records, runId, action),
    ]));
  }

  /**
   * 为已由实时页面验证的 expected-after 或 expected-before 效果追加或复用一条审计。
   *
   * @param claim - RunStore 在 generation 冻结窗口内签发的 claim。
   * @param action - 已通过实时页面效果对账的 UNKNOWN Action。
   * @returns 已存在或新追加的审计证据；冲突与持久化失败保持可区分。
   * @remarks 调用方必须先完成页面对账；本方法不读取页面，也不推断原执行归因。
   */
  async commitEffectResolution(
    claim: FencedRunClaim,
    action: DurableAction,
    status: 'verified' | 'failed',
  ): Promise<ReconciliationAuditCommit> {
    const existing = await this.inspect(claim.runId, action);
    if (
      (status === 'verified'
        && (existing.kind === 'verified_execution' || existing.kind === 'verified_reconciliation'))
      || (status === 'failed' && existing.kind === 'verified_failure')
    ) {
      return { ok: true, evidence: existing, appended: false };
    }
    if (
      existing.kind === 'verified_execution'
      || existing.kind === 'verified_failure'
      || existing.kind === 'verified_reconciliation'
    ) {
      return {
        ok: false,
        kind: 'conflict',
        reason: 'The existing terminal audit disagrees with the live reconciliation result.',
      };
    }
    if (existing.kind === 'conflict') {
      return { ok: false, kind: 'conflict', reason: existing.reason };
    }
    if (existing.kind === 'unavailable') {
      return { ok: false, kind: 'persistence', reason: existing.reason };
    }
    if (!isReconcilableEffect(action.reconciliation)) {
      return {
        ok: false,
        kind: 'conflict',
        reason: 'This action has no auditable expected-after reconciliation contract.',
      };
    }

    try {
      await this.log.append({
        recordType: 'action_reconciliation',
        eventId: reconciliationEventId(action.id),
        timestamp: new Date().toISOString(),
        runId: claim.runId,
        actionId: action.id,
        fence: { kind: 'run_generation', generation: claim.generation },
        actor: 'system',
        actionVerb: action.verb,
        reconciliationKind: action.reconciliation.kind,
        intentDigest: action.intentDigest,
        pageDigest: action.pageDigest,
        result: status === 'verified' ? 'effect_verified' : 'effect_absent',
        executionAttribution: 'unknown',
        verification: {
          checked: true,
          ok: status === 'verified',
          source: 'live_page',
          basis: status === 'verified' ? 'expected_after' : 'expected_before',
        },
      });
    } catch {
      return {
        ok: false,
        kind: 'persistence',
        reason: 'The reconciliation audit could not be committed.',
      };
    }

    const committed = await this.inspect(claim.runId, action);
    if (
      (status === 'verified'
        && (committed.kind === 'verified_execution' || committed.kind === 'verified_reconciliation'))
      || (status === 'failed' && committed.kind === 'verified_failure')
    ) {
      return { ok: true, evidence: committed, appended: true };
    }
    if (committed.kind === 'conflict') {
      return { ok: false, kind: 'conflict', reason: committed.reason };
    }
    if (committed.kind === 'unavailable') {
      return { ok: false, kind: 'persistence', reason: committed.reason };
    }
    return {
      ok: false,
      kind: 'persistence',
      reason: 'The reconciliation audit could not be read back after it was appended.',
    };
  }
}

function validExecutionAudit(entry: OperationLogEntry): boolean {
  return entry.status === 'executed'
    && entry.verification?.checked === true
    && entry.verification.ok === true;
}

function executionEvidence(
  entry: OperationLogEntry,
  action: DurableAction,
): ActionAuditEvidence | undefined {
  if (!validExecutionBinding(entry, action)) return undefined;
  if (validExecutionAudit(entry)) return { kind: 'verified_execution' };
  if (
    entry.status === 'failed'
    && entry.verification?.checked === true
    && entry.verification.ok === false
  ) return { kind: 'verified_failure' };
  return undefined;
}

function completionEvidence(
  records: readonly OperationLogRecord[],
  runId: string,
  action: DurableAction,
): CompletionActionAuditEvidence {
  const execution = records.filter((entry): entry is OperationLogEntry => (
    entry.recordType === 'write_operation'
    && entry.runId === runId
    && entry.actionId === action.id
  ));
  const expectedEventId = reconciliationEventId(action.id);
  const reconciliation = records.filter((entry): entry is ActionReconciliationLogEntry => (
    entry.recordType === 'action_reconciliation'
    && (
      (entry.runId === runId && entry.actionId === action.id)
      || entry.eventId === expectedEventId
    )
  ));

  if (execution.length > 1 || reconciliation.length > 1) {
    return conflict('More than one terminal audit record exists for this write.');
  }
  if (execution.length === 1 && reconciliation.length === 1) {
    return conflict('Execution and reconciliation audits both claim this write.');
  }
  if (reconciliation.length === 1) {
    return reconciliationEvidence(reconciliation[0]!, expectedEventId, runId, action)
      ?? conflict('The reconciliation audit is not valid for this write.');
  }
  if (execution.length === 0) return { kind: 'missing' };

  const entry = execution[0]!;
  if (!validExecutionBinding(entry, action)) {
    return conflict('The execution audit is not bound to this Action and Run generation.');
  }
  if (validExecutionAudit(entry)) return { kind: 'verified_execution' };
  if (
    entry.status === 'failed'
    && entry.verification?.checked === true
    && entry.verification.ok === false
  ) return { kind: 'verified_failure' };
  if (entry.status === 'cancelled' || entry.status === 'refused') {
    return { kind: 'verified_cancellation' };
  }
  return conflict('The execution audit does not agree with a terminal Action outcome.');
}

function validExecutionBinding(entry: OperationLogEntry, action: DurableAction): boolean {
  if (entry.eventId === undefined && entry.fence === undefined) return true;
  return entry.eventId === `action-execution:${action.id}`
    && entry.fence?.kind === 'run_generation'
    && Number.isInteger(entry.fence.generation)
    && entry.fence.generation >= 1;
}

function reconciliationEvidence(
  entry: ActionReconciliationLogEntry,
  eventId: string,
  runId: string,
  action: DurableAction,
): ActionAuditEvidence | undefined {
  const bindingMatches = entry.eventId === eventId
    && entry.runId === runId
    && entry.actionId === action.id
    && entry.fence?.kind === 'run_generation'
    && Number.isInteger(entry.fence.generation)
    && entry.fence.generation >= 1
    && entry.actionVerb === action.verb
    && entry.reconciliationKind === action.reconciliation.kind
    && (
      entry.intentDigest === action.intentDigest
      || (entry.intentDigest === undefined && action.reconciliation.kind === 'fill_value')
    )
    && entry.pageDigest === action.pageDigest
    && entry.executionAttribution === 'unknown'
    && entry.verification.checked === true
    && entry.verification.source === 'live_page';
  if (!bindingMatches) return undefined;
  if (
    entry.result === 'effect_verified'
    && entry.verification.ok === true
    && entry.verification.basis === 'expected_after'
  ) return { kind: 'verified_reconciliation' };
  if (
    entry.result === 'effect_absent'
    && entry.verification.ok === false
    && entry.verification.basis === 'expected_before'
  ) return { kind: 'verified_failure' };
  return undefined;
}

function reconciliationEventId(actionId: string): string {
  return `action-reconciliation:${actionId}`;
}

function conflict(reason: string): Extract<ActionAuditEvidence, { kind: 'conflict' }> {
  return { kind: 'conflict', reason };
}
