import type { CompletionActionAuditEvidence } from './actionAudit.js';
import { ActionAudit } from './actionAudit.js';
import {
  completionPermitDigest,
  completionWitnessDigest,
  type CompletionPermitBinding,
  type CompletionWitnessInput,
  type DurableCompletionState,
  type DurableTaskEvidence,
} from './completionState.js';
import { durableIntentDigest } from './effectContract.js';
import {
  durableActionId,
  type DurableAction,
  type DurableRun,
} from './run.js';

/** Completion Gate 调用的实时只读复核端口。 */
export type CompletionLiveRevalidator = {
  inspect(
    run: DurableRun,
    evidence: readonly DurableTaskEvidence[],
    signal?: AbortSignal,
  ): Promise<
    | { status: 'verified'; witness: CompletionWitnessInput }
    | { status: 'rejected'; reason: string }
  >;
};

const completionPermitBrand: unique symbol = Symbol('CompletionPermit');

/**
 * 只有 Completion Gate 在结构、审计、任务证据和实时页面全部闭合后才能构造的许可。
 *
 * @remarks 品牌不会序列化；RunStore 会重新校验完整绑定并只持久化可审计字段。
 */
export type CompletionPermit = CompletionPermitBinding & {
  digest: string;
  witness?: CompletionWitnessInput;
  readonly [completionPermitBrand]: true;
};

/** RunStore 用该检查拒绝任何未由本 Gate 实例化的结构相同对象。 */
export function isCompletionPermit(value: unknown): value is CompletionPermit {
  return Boolean(
    value
    && typeof value === 'object'
    && (value as { [completionPermitBrand]?: unknown })[completionPermitBrand] === true,
  );
}

/** Completion Gate 可原样交给 RunStore 的决议。 */
export type CompletionGateDecision =
  | { status: 'verified'; permit: CompletionPermit }
  | { status: 'rejected'; reason: string };

/**
 * 在模型候选与 Run terminal 之间执行唯一的任务级完成协议。
 *
 * @remarks
 * Gate 不把模型总结当作事实。所有候选都检查完整 Action/Audit；成功候选还必须引用
 * 本 Run 的非 synthetic 外部证据，并由只读 revalidator 在当前 owner generation 下复核。
 */
export class CompletionGate {
  constructor(
    private readonly audit: ActionAudit,
    private readonly revalidator: CompletionLiveRevalidator,
  ) {}

  /** 检查候选并在全部事实闭合后签发一次 generation-bound permit。 */
  async verify(
    run: DurableRun,
    candidate: DurableCompletionState,
    generation: number,
    signal?: AbortSignal,
  ): Promise<CompletionGateDecision> {
    const cursorProblem = completionCursorProblem(run, candidate);
    if (cursorProblem) return rejected(cursorProblem);

    const evidenceResult = completionEvidence(run, candidate);
    if (!evidenceResult.ok) return rejected(evidenceResult.reason);

    const actions = Object.values(run.actions).sort((left, right) => (
      left.round - right.round || left.id.localeCompare(right.id)
    ));
    for (const action of actions) {
      const problem = actionStructureProblem(run, action);
      if (problem) return rejected(problem);
    }

    if (actions.length > 0) {
      const auditEvidence = await this.audit.inspectForCompletion(run.id, actions);
      for (const action of actions) {
        const problem = actionAuditProblem(action, auditEvidence[action.id]);
        if (problem) return rejected(problem);
      }
    }

    let witness: CompletionWitnessInput | undefined;
    if (candidate.outcome === 'done') {
      const revalidation = await this.revalidator.inspect(run, evidenceResult.evidence, signal);
      if (revalidation.status === 'rejected') return revalidation;
      witness = revalidation.witness;
    }

    const binding: CompletionPermitBinding = {
      runId: run.id,
      generation,
      candidateId: candidate.id,
      outcome: candidate.outcome,
      evidenceIds: [...candidate.evidenceIds],
      actionIds: actions.map((action) => action.id),
      ...(witness ? { witnessDigest: completionWitnessDigest(witness) } : {}),
    };
    return {
      status: 'verified',
      permit: {
        ...binding,
        digest: completionPermitDigest(binding),
        ...(witness ? { witness } : {}),
        [completionPermitBrand]: true,
      },
    };
  }
}

function completionCursorProblem(
  run: DurableRun,
  candidate: DurableCompletionState,
): string | undefined {
  if (run.lifecycle !== 'active' || run.phase !== 'dispatching_tools') {
    return 'Completion was rejected because the durable execution cursor is not active.';
  }
  if (run.completion?.id !== candidate.id || candidate.status !== 'checking') {
    return 'Completion was rejected because its durable candidate is no longer checking.';
  }
  if (run.round !== candidate.round) {
    return 'Completion was rejected because its model round does not match the Run cursor.';
  }
  if (run.wait) {
    return 'Completion was rejected because the Run is still waiting for an external decision.';
  }
  if (run.pendingTerminal) {
    return 'Completion was rejected because another terminal projection is already pending.';
  }

  const checkpoint = run.rounds.find((round) => round.round === candidate.round);
  if (!checkpoint) return 'Completion was rejected because its model checkpoint is missing.';
  for (const prior of run.rounds.filter((round) => round.round < candidate.round)) {
    if (prior.response.toolCalls.some((call) => !prior.toolResults[call.id])) {
      return `Completion was rejected because model round ${prior.round} has an unresolved tool call.`;
    }
  }

  if (checkpoint.plan?.kind !== 'completion_request') {
    return 'Completion was rejected because it uses the retired implicit/finish protocol.';
  }
  const expectedTool = candidate.outcome === 'done' ? 'complete_task' : 'report_blocked';
  const call = checkpoint.response.toolCalls.find((item) => item.id === candidate.toolCallId);
  if (
    !call
    || call.name !== expectedTool
    || checkpoint.toolResults[call.id]
    || checkpoint.plan.toolCallId !== call.id
    || checkpoint.plan.source !== candidate.source
    || checkpoint.plan.outcome !== candidate.outcome
    || checkpoint.plan.summary !== candidate.summary
    || !sameStrings(checkpoint.plan.evidenceIds, candidate.evidenceIds)
  ) return `Completion was rejected because its ${expectedTool} checkpoint is inconsistent.`;
  return undefined;
}

function completionEvidence(
  run: DurableRun,
  candidate: DurableCompletionState,
): { ok: true; evidence: DurableTaskEvidence[] } | { ok: false; reason: string } {
  if (candidate.outcome === 'blocked') {
    return candidate.source === 'report_blocked' && candidate.evidenceIds.length === 0
      ? { ok: true, evidence: [] }
      : { ok: false, reason: 'Completion was rejected because a blocker used the success-evidence protocol.' };
  }
  if (candidate.source !== 'complete_task' || candidate.evidenceIds.length === 0) {
    return { ok: false, reason: 'Completion was rejected because success has no explicit task evidence.' };
  }
  if (!sameStrings(candidate.evidenceIds, [...new Set(candidate.evidenceIds)].sort())) {
    return { ok: false, reason: 'Completion was rejected because task evidence IDs are not canonical.' };
  }

  const byId = new Map<string, { evidence: DurableTaskEvidence; synthetic: boolean }>();
  for (const checkpoint of run.rounds) {
    for (const result of Object.values(checkpoint.toolResults)) {
      if (result.taskEvidence) {
        byId.set(result.taskEvidence.id, {
          evidence: result.taskEvidence,
          synthetic: result.synthetic === true,
        });
      }
    }
  }
  const latestActionRound = Math.max(0, ...Object.values(run.actions).map((action) => action.round));
  const evidence: DurableTaskEvidence[] = [];
  for (const id of candidate.evidenceIds) {
    if (!id.startsWith(`${run.id}:`)) {
      return {
        ok: false,
        reason:
          `Completion was rejected because task evidence ${id} belongs to a different Durable Run. `
          + 'Obtain fresh browser evidence in the current Run.',
      };
    }
    const found = byId.get(id);
    if (!found || found.synthetic) {
      return { ok: false, reason: `Completion was rejected because task evidence ${id} is missing or synthetic.` };
    }
    if (found.evidence.round >= candidate.round) {
      return { ok: false, reason: `Completion was rejected because task evidence ${id} is not from a prior round.` };
    }
    if (found.evidence.round < latestActionRound) {
      return { ok: false, reason: `Completion was rejected because task evidence ${id} predates the latest Action.` };
    }
    if (found.evidence.kind === 'verified_action') {
      const action = found.evidence.actionId ? run.actions[found.evidence.actionId] : undefined;
      if (!action || action.status !== 'verified' || action.round !== found.evidence.round) {
        return { ok: false, reason: `Completion was rejected because task evidence ${id} has no verified Action.` };
      }
    }
    evidence.push(found.evidence);
  }
  return { ok: true, evidence };
}

function actionStructureProblem(run: DurableRun, action: DurableAction): string | undefined {
  if (durableActionId(run.id, action.round, action.toolCallId) !== action.id) {
    return `Completion was rejected because Action ${action.id} has an invalid durable identity.`;
  }
  const expectedIntentDigest = durableIntentDigest({
    verb: action.verb,
    pageDigest: action.pageDigest,
    ...(action.target ? { target: action.target } : {}),
    effect: action.reconciliation,
  });
  if (expectedIntentDigest !== action.intentDigest) {
    return `Completion was rejected because Action ${action.id} no longer matches its intent.`;
  }

  const checkpoint = run.rounds.find((round) => round.round === action.round);
  const call = checkpoint?.response.toolCalls.find((item) => item.id === action.toolCallId);
  if (!checkpoint || !call || !checkpoint.toolResults[action.toolCallId]) {
    return `Completion was rejected because Action ${action.id} has no committed tool result.`;
  }
  if (action.status !== 'verified' && action.status !== 'failed' && action.status !== 'cancelled') {
    return `Completion was rejected because Action ${action.id} is still ${action.status}.`;
  }
  if (
    (action.status === 'verified' || action.status === 'failed')
    && action.authorization?.status !== 'approved'
  ) return `Completion was rejected because Action ${action.id} has no durable authorization.`;
  return undefined;
}

function actionAuditProblem(
  action: DurableAction,
  evidence: CompletionActionAuditEvidence | undefined,
): string | undefined {
  if (!evidence) {
    return `Completion was rejected because Action ${action.id} has no audit classification.`;
  }
  if (evidence.kind === 'unavailable' || evidence.kind === 'conflict') {
    return `Completion was rejected because Action ${action.id} audit is unsafe: ${evidence.reason}`;
  }

  if (action.status === 'verified') {
    if (action.auditRecorded !== true) {
      return `Completion was rejected because verified Action ${action.id} is not durably audited.`;
    }
    if (evidence.kind !== 'verified_execution' && evidence.kind !== 'verified_reconciliation') {
      return `Completion was rejected because verified Action ${action.id} has ${evidence.kind} audit evidence.`;
    }
    return undefined;
  }

  if (action.status === 'failed') {
    if (action.auditRecorded !== true || evidence.kind !== 'verified_failure') {
      return `Completion was rejected because failed Action ${action.id} lacks matching failure audit evidence.`;
    }
    return undefined;
  }

  if (action.auditRecorded === false && evidence.kind === 'missing') return undefined;
  if (action.auditRecorded === true && evidence.kind === 'verified_cancellation') return undefined;
  return `Completion was rejected because cancelled Action ${action.id} does not match its audit evidence.`;
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function rejected(reason: string): CompletionGateDecision {
  return { status: 'rejected', reason };
}
