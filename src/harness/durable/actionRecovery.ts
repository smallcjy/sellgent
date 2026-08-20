import type {
  DurableAction,
  RunClaim,
  RunStore,
} from '../session/sessionStore.js';
import type { ActionAudit, ActionAuditEvidence } from './actionAudit.js';
import type { ActionEffectReconciler, ActionEffectResult } from './actionEffect.js';

type ActionRecoveryDeps = {
  audit: ActionAudit;
  effect: ActionEffectReconciler;
  fence: Pick<RunStore, 'withClaimFence'>;
};

/** UNKNOWN Action 收敛后交给 RunStore 原子提交的完整结果。 */
export type ActionRecoveryResult = ActionEffectResult & {
  auditRecorded: boolean;
};

/**
 * 页面效果已经确认，但恢复审计暂时无法持久化。
 *
 * @remarks Kernel 必须保持 Action 为 UNKNOWN 并结束本次尝试；下一次 `/resume` 会重新
 * 读取页面和审计，且不会重放写操作。
 */
export class ActionRecoveryCheckpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ActionRecoveryCheckpointError';
  }
}

/**
 * 组合 durable audit 与 live page 两个独立事实源，收敛单个 UNKNOWN Action。
 *
 * @remarks
 * 该协调器永远不执行写操作。原执行审计存在时，它与实时页面共同证明恢复成功；
 * 原执行审计缺失时，它只在 RunStore claim fence 内记录“expected-after 效果存在、
 * 执行归因未知”。
 */
export class ActionRecovery {
  constructor(private readonly deps: ActionRecoveryDeps) {}

  /**
   * 收敛一个 UNKNOWN Action，不重放其浏览器写入。
   *
   * @param claim - 当前恢复 owner 的 generation claim。
   * @param action - 与 pending tool call 绑定的 durable Action。
   * @param signal - 只读页面探查的取消信号。
   * @returns 可原子提交到 RunStore 的 Action 结果。
   */
  async reconcile(
    claim: RunClaim,
    action: DurableAction,
    signal?: AbortSignal,
  ): Promise<ActionRecoveryResult> {
    const audit = await this.deps.audit.inspect(claim.runId, action);
    if (audit.kind === 'conflict') {
      return recoveryRequired(audit.reason, false);
    }
    if (audit.kind === 'unavailable') {
      throw new ActionRecoveryCheckpointError(
        `${audit.reason} Use /resume to retry recovery without replaying the write.`,
      );
    }

    const effect = await this.deps.effect.reconcileAction(action, signal);
    if (effect.status === 'recovery_required') {
      return {
        ...effect,
        auditRecorded: hasVerifiedAudit(audit),
      };
    }

    let evidence = audit;
    if (audit.kind === 'missing') {
      const committed = await this.deps.fence.withClaimFence(
        claim,
        (fencedClaim) => this.deps.audit.commitEffectResolution(
          fencedClaim,
          action,
          effect.status,
        ),
      );
      if (!committed.ok) {
        if (committed.kind === 'conflict') {
          return recoveryRequired(committed.reason, false);
        }
        throw new ActionRecoveryCheckpointError(
          `${committed.reason} Use /resume to retry recovery without replaying the write.`,
        );
      }
      evidence = committed.evidence;
    }

    if (!evidenceMatchesEffect(evidence, effect.status)) {
      return recoveryRequired(
        'The terminal audit disagrees with the live side-effect reconciliation.',
        hasVerifiedAudit(evidence),
      );
    }
    if (effect.status === 'failed') {
      return {
        status: 'failed',
        auditRecorded: true,
        content:
          'The live target still matches its pre-write state. The interrupted action had '
          + 'no verified effect and was not replayed.',
      };
    }
    return evidence.kind === 'verified_execution'
      ? {
          status: 'verified',
          auditRecorded: true,
          content:
            'Recovered write verified from its execution audit and the live page; '
            + 'the interrupted action was not replayed.',
        }
      : {
          status: 'verified',
          auditRecorded: true,
          content:
            'The expected post-write state matches the live page. The original execution '
            + 'is not attributable, and the interrupted action was not replayed.',
        };
  }
}

function hasVerifiedAudit(evidence: ActionAuditEvidence): boolean {
  return evidence.kind === 'verified_execution'
    || evidence.kind === 'verified_failure'
    || evidence.kind === 'verified_reconciliation';
}

function evidenceMatchesEffect(
  evidence: ActionAuditEvidence,
  status: 'verified' | 'failed',
): boolean {
  return status === 'verified'
    ? evidence.kind === 'verified_execution' || evidence.kind === 'verified_reconciliation'
    : evidence.kind === 'verified_failure';
}

function recoveryRequired(reason: string, auditRecorded: boolean): ActionRecoveryResult {
  return { status: 'recovery_required', content: reason, auditRecorded };
}
