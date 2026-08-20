import type { OperationLog } from '../../runtime/logging/operationLog.js';
import type { ChannelOutcome, VerifiedChannelOutcome } from '../channel/channel.js';
import type { Gate } from '../gate/gate.js';
import type { FencedRunClaim } from '../session/sessionStore.js';
import { BROWSER_TOOL_NAME } from './tools.js';

interface OperationRecorderUI {
  onNotice(message: string, kind?: 'warning' | 'error' | 'info'): void;
}

interface OperationRecorderDeps {
  log: OperationLog;
  gate: Gate;
  ui: OperationRecorderUI;
}

/** 把一条执行审计绑定到可恢复 Action 的稳定身份。 */
export type ActionAuditContext = { runId: string; actionId: string };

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
    fence?: FencedRunClaim,
  ): Promise<boolean> {
    try {
      if (action && (!fence || fence.runId !== action.runId)) return false;
      const isWrite = outcome.kind === 'ran' && outcome.verbClass === 'write';
      const audit = outcome.kind === 'ran' ? outcome.audit : undefined;
      const verdict = verificationOf(outcome);

      await this.deps.log.append({
        recordType: 'write_operation',
        ...(action
          ? {
              ...action,
              eventId: `action-execution:${action.actionId}`,
              fence: { kind: 'run_generation' as const, generation: fence!.generation },
            }
          : {}),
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
                      ...(audit.approvalReference
                        ? { reference: { ...audit.approvalReference } }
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
}

function verificationOf(outcome: ChannelOutcome | VerifiedChannelOutcome) {
  return outcome.kind === 'ran' && 'verdict' in outcome
    ? outcome.verdict
    : undefined;
}
