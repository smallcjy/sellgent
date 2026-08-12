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

export class OperationRecorder {
  constructor(private readonly deps: OperationRecorderDeps) {}

  /**
   * Records reads as well as writes so an absent gate step is distinguishable
   * from an absent log. Logging failure is visible but never interrupts the
   * browser task; approval and verification facts are copied from the Gate's
   * outcome rather than re-derived here.
   */
  async record(
    parsed: { command: string[]; purpose: string },
    outcome: ChannelOutcome | VerifiedChannelOutcome,
    instruction: string,
    knowledgeUsed: readonly string[] = [],
  ): Promise<void> {
    try {
      const isWrite = outcome.kind === 'ran' && outcome.verbClass === 'write';
      const audit = outcome.kind === 'ran' ? outcome.audit : undefined;
      const verdict = verificationOf(outcome);

      await this.deps.log.append({
        recordType: 'write_operation',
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
                    // Approval strength and column binding must reflect the
                    // credential that actually executed, not a second verdict.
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
    } catch {
      this.deps.ui.onNotice('This step could not be written to the audit log.', 'info');
    }
  }
}

function verificationOf(outcome: ChannelOutcome | VerifiedChannelOutcome) {
  return outcome.kind === 'ran' && 'verdict' in outcome
    ? outcome.verdict
    : undefined;
}
