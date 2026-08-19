import type { OperationLog } from '../../runtime/logging/operationLog.js';
import type { ChannelOutcome, VerifiedChannelOutcome } from '../channel/channel.js';
import type { Gate } from '../gate/gate.js';
import { BROWSER_TOOL_NAME } from './tools.js';

interface OperationRecorderUI {
  onNotice(message: string, kind?: 'warning' | 'error' | 'info'): void;
}

interface OperationRecorderDeps {
  log: OperationLog;
  gate: Gate;
  ui: OperationRecorderUI;
}

/** 把一条写审计绑定到可恢复 Action 的稳定身份。 */
export type ActionAuditContext = { runId: string; actionId: string };

/** UNKNOWN 对账前对 action-bound 审计记录的完整性检查。 */
export type ActionAuditCheck =
  | { ok: true }
  | { ok: false; reason: string };

export class OperationRecorder {
  constructor(private readonly deps: OperationRecorderDeps) {}

  /**
   * 读写操作都落审计，因此“没有经过 Gate”和“审计记录缺失”可以区分。
   * 批准和验证事实直接复制 Gate 的结果，禁止在记录层二次推断。
   * Action 写入审计失败时返回 false，上层必须收敛为 recovery_required，不得报告成功。
   */
  async record(
    parsed: { command: string[]; purpose: string },
    outcome: ChannelOutcome | VerifiedChannelOutcome,
    instruction: string,
    knowledgeUsed: readonly string[] = [],
    action?: ActionAuditContext,
  ): Promise<boolean> {
    try {
      const isWrite = outcome.kind === 'ran' && outcome.verbClass === 'write';
      const audit = outcome.kind === 'ran' ? outcome.audit : undefined;
      const verdict = verificationOf(outcome);

      await this.deps.log.append({
        recordType: 'write_operation',
        ...(action ? action : {}),
        timestamp: new Date().toISOString(),
        rawInstruction: instruction,
        toolCall: { name: BROWSER_TOOL_NAME, args: parsed.command },
        before: audit?.before ?? null,
        after: audit?.after ?? null,
        ...(knowledgeUsed.length > 0 ? { knowledgeUsed: [...knowledgeUsed] } : {}),
        status:
          outcome.kind === 'refused'
            ? 'cancelled'
            : verdict?.ok === false
              ? 'failed'
              : 'executed',
        ...(outcome.kind === 'refused'
          ? { error: outcome.message }
          : {
              risk: isWrite ? this.deps.gate.classifyRisk(parsed.command) : ('low' as const),
              ...(audit
                ? {
                    // 批准强度和列绑定必须来自真正执行的 credential，不能再次判定。
                    decision:
                      audit.approvalMode === 'auto'
                        ? ('auto_approve' as const)
                        : audit.sensitivity === 'sensitive'
                          ? ('double_confirm' as const)
                          : ('confirm' as const),
                    approval: {
                      mode: audit.approvalMode,
                      permissionLevel: audit.permissionLevel,
                      sensitivity: audit.sensitivity,
                      ...(audit.columnVerified ? { columnVerified: true as const } : {}),
                      ...(audit.sensitivityReason
                        ? { sensitivityReason: audit.sensitivityReason }
                        : {}),
                    },
                  }
                : { decision: 'auto_approve' as const }),
              ...(verdict
                ? {
                    verification: {
                      checked: true,
                      ok: verdict.ok,
                      observed: verdict.observed,
                      ...(verdict.ok ? {} : { failure: verdict.failure }),
                    },
                  }
                : isWrite
                  ? { verification: { checked: false } }
                  : {}),
            }),
      });
      return true;
    } catch {
      this.deps.ui.onNotice('This step could not be written to the audit log.', 'info');
      return false;
    }
  }

  /**
   * 要求 action 恰好存在一条已执行且写后验证成功的审计记录。
   *
   * @param runId - 恢复中 Run 的稳定 ID。
   * @param actionId - UNKNOWN action 的稳定 ID。
   * @returns 审计记录可用时返回 ok；缺失、重复或未验证均返回可展示原因。
   */
  async verifiedActionAudit(runId: string, actionId: string): Promise<ActionAuditCheck> {
    const matches = (await this.deps.log.load()).filter((entry) => (
      entry.recordType === 'write_operation'
      && entry.runId === runId
      && entry.actionId === actionId
    ));
    if (matches.length !== 1) {
      return {
        ok: false,
        reason: matches.length === 0
          ? 'No durable audit record exists for the interrupted write.'
          : 'More than one durable audit record exists for the interrupted write.',
      };
    }
    const [entry] = matches;
    if (
      entry?.recordType !== 'write_operation'
      || entry.status !== 'executed'
      || entry.verification?.checked !== true
      || entry.verification.ok !== true
    ) {
      return {
        ok: false,
        reason: 'The durable audit record does not prove a successfully verified write.',
      };
    }
    return { ok: true };
  }
}

function verificationOf(outcome: ChannelOutcome | VerifiedChannelOutcome) {
  return outcome.kind === 'ran' && 'verdict' in outcome
    ? outcome.verdict
    : undefined;
}
