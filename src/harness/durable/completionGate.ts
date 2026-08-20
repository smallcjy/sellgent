import type { CompletionActionAuditEvidence } from './actionAudit.js';
import { ActionAudit } from './actionAudit.js';
import type { DurableCompletionState } from './completionState.js';
import { durableIntentDigest } from './effectContract.js';
import {
  durableActionId,
  type DurableAction,
  type DurableRun,
} from '../session/sessionStore.js';

/** Completion Gate 可原样提交给 RunStore 的只读决议。 */
export type CompletionGateDecision =
  | { status: 'verified' }
  | { status: 'rejected'; reason: string };

/**
 * 在模型 completion 候选与 Run terminal 之间执行结构化一致性检查。
 *
 * @remarks
 * Gate 不读取模型总结来推断执行状态，也不修复 Action。`done` 只有在执行游标闭合、
 * 所有写 Action 已进入安全终态且外部 audit 与 Run State 相符时才可通过。`blocked`
 * 不声明任务成功，因此只要求 completion 游标自身合法。
 */
export class CompletionGate {
  constructor(private readonly audit: ActionAudit) {}

  /** 只读检查一个已持久化的 completion 候选。 */
  async inspect(
    run: DurableRun,
    candidate: DurableCompletionState,
  ): Promise<CompletionGateDecision> {
    const cursorProblem = completionCursorProblem(run, candidate);
    if (cursorProblem) return rejected(cursorProblem);
    if (candidate.outcome === 'blocked') return { status: 'verified' };

    const actions = Object.values(run.actions).sort((left, right) => (
      left.round - right.round || left.id.localeCompare(right.id)
    ));
    for (const action of actions) {
      const problem = actionStructureProblem(run, action);
      if (problem) return rejected(problem);
    }

    if (actions.length === 0) return { status: 'verified' };
    const evidence = await this.audit.inspectForCompletion(run.id, actions);
    for (const action of actions) {
      const problem = actionAuditProblem(action, evidence[action.id]);
      if (problem) return rejected(problem);
    }
    return { status: 'verified' };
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
  if (!checkpoint) {
    return 'Completion was rejected because its model checkpoint is missing.';
  }
  for (const prior of run.rounds.filter((round) => round.round < candidate.round)) {
    const pending = prior.response.toolCalls.some((call) => !prior.toolResults[call.id]);
    if (pending) {
      return `Completion was rejected because model round ${prior.round} has an unresolved tool call.`;
    }
  }

  if (candidate.source === 'model_response') {
    if (candidate.toolCallId || checkpoint.response.toolCalls.length > 0) {
      return 'Completion was rejected because the implicit candidate has tool calls.';
    }
    return undefined;
  }

  const call = checkpoint.response.toolCalls.find((item) => item.id === candidate.toolCallId);
  if (!call || call.name !== 'finish') {
    return 'Completion was rejected because its finish tool checkpoint is missing.';
  }
  if (checkpoint.toolResults[call.id]) {
    return 'Completion was rejected because its finish tool was already resolved.';
  }
  return undefined;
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
  if (
    action.status !== 'verified'
    && action.status !== 'failed'
    && action.status !== 'cancelled'
  ) {
    return `Completion was rejected because Action ${action.id} is still ${action.status}.`;
  }
  if (
    (action.status === 'verified' || action.status === 'failed')
    && action.authorization?.status !== 'approved'
  ) {
    return `Completion was rejected because Action ${action.id} has no durable authorization.`;
  }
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
    if (
      evidence.kind !== 'verified_execution'
      && evidence.kind !== 'verified_reconciliation'
    ) {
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

function rejected(reason: string): CompletionGateDecision {
  return { status: 'rejected', reason };
}
