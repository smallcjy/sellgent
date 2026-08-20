import type { LlmResponse } from '../../runtime/llm/types.js';
import {
  durableActionPlanProblem,
  type DurableActionPlan,
  type DurablePlannedAction,
} from './actionPlan.js';
import {
  durableCompletionId,
  durableTaskEvidenceId,
  isTaskEvidenceBrowserCommand,
  taskEvidenceMarker,
  type DurableTaskEvidence,
} from './completionState.js';
import { durableFactDigest } from './effectContract.js';
import {
  durableDuplicateReadCallIds,
  durableProgressStop,
  normalizeProgressFact,
  recordDurableRoundProgress,
  type DurableProgressRound,
} from './progressState.js';
import {
  applyRunBudgetCharge,
  assertRunBudgetAvailable,
} from './runBudget.js';
import {
  isDurableFactDigest,
  sameOrderedStrings,
} from './runSnapshot.js';
import {
  durableActionId,
  durableUserInputRequestId,
  pendingSideEffectActionIds,
  RunCheckpointError,
  type CommitToolResultInput,
  type DurableAction,
  type DurableActionStatus,
  type DurableModelRound,
  type DurableRun,
  type RunBudgetCharge,
  type RunCapabilityBinding,
} from './run.js';

/**
 * @internal
 * @module run-transition
 *
 * Purpose: Own deterministic model and tool checkpoint state transitions.
 * Architecture: Mutates an in-memory Durable Run and returns the exact audit-event payload;
 * persistence supplies the transaction and commits the resulting snapshot.
 * Dependencies: Durable Run contracts, plan validation, progress accounting, evidence binding,
 * completion identities, and budget rules.
 * Consumers: RunStore persistence implementations.
 * Maintainer notes: Every transition must either complete synchronously or throw before persistence.
 * Modification scenarios: Change this module when model/tool checkpoint semantics change.
 * Performance considerations: Work is linear in the current round's calls and recorded Actions.
 * Known limitations: Approval, recovery ownership, and Session projection transitions remain separate.
 */

/**
 * Input frozen into a committed model checkpoint.
 *
 * @property round - Model round being committed.
 * @property response - Provider response preserved in the checkpoint.
 * @property toolsetDigest - Digest of the tool schema visible to the model.
 * @property capabilityBindings - Capability generation bound to the response.
 * @property plan - Validated, normalized plan derived from the response.
 * @property budgetCharge - Model usage charged atomically with the checkpoint.
 */
export type ModelCheckpointCommit = {
  round: number;
  response: LlmResponse;
  toolsetDigest: string;
  capabilityBindings: RunCapabilityBinding[];
  plan: DurableActionPlan;
  budgetCharge: RunBudgetCharge;
};

/**
 * Input frozen into a committed tool checkpoint.
 *
 * @property round - Model round that owns the tool call.
 * @property callId - Provider tool-call identity.
 * @property result - Complete durable result committed for the call.
 */
export type ToolCheckpointCommit = {
  round: number;
  callId: string;
  result: CommitToolResultInput;
};

/**
 * Selects the durable event emitted for a normalized model result.
 *
 * @param plan - Normalized action plan committed with the model response.
 * @returns Stable checkpoint event name.
 */
export function modelCheckpointEventType(plan: DurableActionPlan): string {
  return plan.kind === 'rejected'
    ? 'PLAN_REJECTED'
    : plan.kind === 'semantic_response'
      ? 'MODEL_RESPONDED'
      : plan.kind === 'input_request'
        ? 'USER_INPUT_REQUESTED'
        : plan.kind === 'completion_request' || plan.kind === 'terminal'
          ? 'COMPLETION_CHECK_STARTED'
          : 'MODEL_COMPLETED';
}

/**
 * Moves a Run into one in-flight model attempt.
 *
 * @param run - Mutable Durable Run owned by the current claim.
 * @param round - Model round being started.
 * @returns Audit payload for `MODEL_STARTED`.
 */
export function startModelCheckpoint(
  run: DurableRun,
  round: number,
): Record<string, unknown> {
  assertRunBudgetAvailable(run);
  if (
    run.round !== round
    || (run.phase !== 'ready_for_model' && run.phase !== 'model_in_flight')
    || run.rounds.some((item) => item.round === round)
  ) throw runTransitionError(run, `cannot start model round ${round}`);
  const key = String(round);
  const attempt = (run.modelAttempts[key] ?? 0) + 1;
  run.modelAttempts[key] = attempt;
  run.phase = 'model_in_flight';
  return { logicalStepId: `model:${round}`, eventRound: round, attempt };
}

/**
 * Commits a normalized model response and selects the next Run cursor.
 *
 * @param run - Mutable Durable Run owned by the current claim.
 * @param now - Transaction timestamp used by all facts created in this checkpoint.
 * @param input - Frozen model response, plan, capability, and budget input.
 * @returns Audit payload for the selected model checkpoint event.
 */
export function commitModelCheckpoint(
  run: DurableRun,
  now: string,
  input: ModelCheckpointCommit,
): Record<string, unknown> {
  const { round, response, toolsetDigest, capabilityBindings, plan, budgetCharge } = input;
  if (
    run.round !== round
    || run.phase !== 'model_in_flight'
    || run.rounds.some((item) => item.round === round)
  ) throw runTransitionError(run, `cannot complete model round ${round}`);
  const planProblem = durableActionPlanProblem(response, plan);
  if (planProblem) {
    throw runTransitionError(run, `cannot commit normalized plan: ${planProblem}`);
  }
  applyRunBudgetCharge(run, budgetCharge);
  const checkpoint: DurableModelRound = {
    round,
    response,
    toolsetDigest,
    capabilityBindings,
    plan,
    toolResults: {},
  };
  run.rounds.push(checkpoint);
  run.phase = 'dispatching_tools';
  let progress: DurableProgressRound | undefined;
  if (plan.kind === 'semantic_response') {
    const pendingActionIds = pendingSideEffectActionIds(run);
    if (pendingActionIds.length > 0) {
      throw runTransitionError(
        run,
        `responded cannot hide pending side-effect Actions ${pendingActionIds.join(', ')}`,
      );
    }
    run.phase = 'projecting_session';
    run.pendingTerminal = {
      resolution: { kind: 'responded', summary: plan.summary },
    };
  } else if (plan.kind === 'completion_request' || plan.kind === 'terminal') {
    run.completion = {
      id: durableCompletionId(run.id, round, plan.toolCallId),
      round,
      source: plan.source,
      ...(plan.toolCallId ? { toolCallId: plan.toolCallId } : {}),
      outcome: plan.outcome,
      summary: plan.summary,
      evidenceIds: plan.kind === 'completion_request' ? [...plan.evidenceIds] : [],
      status: 'checking',
      requestedAt: now,
    };
  } else if (plan.kind === 'input_request') {
    if (run.wait) {
      throw runTransitionError(run, `cannot request input while waiting for ${run.wait.kind}`);
    }
    run.wait = {
      kind: 'user_input',
      requestId: durableUserInputRequestId(run.id, round, plan.toolCallId),
      round,
      toolCallId: plan.toolCallId,
      question: plan.question,
      ...(plan.context ? { context: plan.context } : {}),
      since: now,
    };
  } else if (plan.kind === 'rejected') {
    const content = rejectedPlanToolResult(plan);
    for (const call of response.toolCalls) {
      checkpoint.toolResults[call.id] = {
        content,
        completedAt: now,
        synthetic: true,
      };
    }
    run.phase = 'ready_for_model';
    run.round = round + 1;
    progress = recordDurableRoundProgress(run, checkpoint, now);
    applyProgressStop(run, now);
  }
  return {
    logicalStepId: `model:${round}`,
    eventRound: round,
    response,
    toolsetDigest,
    capabilityBindings,
    plan,
    completion: run.completion ?? null,
    ...(progress ? { progress: progressPayload(run, progress) } : {}),
    budgetCharge,
    budgetUsage: run.budget.usage,
  };
}

/**
 * Moves one planned tool call into an attempted state.
 *
 * @param run - Mutable Durable Run owned by the current claim.
 * @param round - Model round that owns the tool call.
 * @param callId - Provider tool-call identity.
 * @returns Audit payload for `TOOL_STARTED`.
 */
export function startToolCheckpoint(
  run: DurableRun,
  round: number,
  callId: string,
): Record<string, unknown> {
  assertRunBudgetAvailable(run);
  const checkpoint = activeModelRound(run, round);
  const call = checkpoint.response.toolCalls.find((candidate) => candidate.id === callId);
  if (!call) {
    throw runTransitionError(run, `tool call ${callId} does not belong to round ${round}`);
  }
  if (
    checkpoint.plan
    && (
      checkpoint.plan.kind !== 'actions'
      || !checkpoint.plan.actions.some((action) => action.callId === callId)
    )
  ) {
    throw runTransitionError(run, `tool call ${callId} is not executable in its normalized plan`);
  }
  if (checkpoint.toolResults[callId]) {
    throw runTransitionError(run, `tool call ${callId} is already completed`);
  }
  const key = toolStepKey(round, callId);
  const attempt = (run.toolAttempts[key] ?? 0) + 1;
  run.toolAttempts[key] = attempt;
  return {
    logicalStepId: `tool:${round}:${callId}`,
    eventRound: round,
    attempt,
    call,
  };
}

/**
 * Commits synthetic results for reads already repeated in the same Run.
 *
 * @param run - Mutable Durable Run owned by the current claim.
 * @param now - Transaction timestamp.
 * @param round - Model round whose duplicate reads are suppressed.
 * @returns Audit payload for `DUPLICATE_READS_SUPPRESSED`.
 */
export function suppressDuplicateReadCheckpoints(
  run: DurableRun,
  now: string,
  round: number,
): Record<string, unknown> {
  const checkpoint = activeModelRound(run, round);
  const callIds = durableDuplicateReadCallIds(run, checkpoint);
  if (callIds.length === 0) {
    throw runTransitionError(run, `round ${round} has no duplicate reads to suppress`);
  }
  for (const callId of callIds) {
    checkpoint.toolResults[callId] = {
      content:
        'This read was not dispatched because the same semantic read already ran twice '
        + 'in this Run. Use the existing facts or change the query or target.',
      completedAt: now,
      synthetic: true,
    };
  }
  let progress: DurableProgressRound | undefined;
  if (checkpoint.response.toolCalls.every((call) => checkpoint.toolResults[call.id])) {
    run.phase = 'ready_for_model';
    run.round = round + 1;
    progress = recordDurableRoundProgress(run, checkpoint, now);
    applyProgressStop(run, now);
  }
  return {
    logicalStepId: `duplicate-reads:${round}`,
    eventRound: round,
    callIds,
    ...(progress ? { progress: progressPayload(run, progress) } : {}),
  };
}

/**
 * Selects the event emitted for a tool result before applying its transition.
 *
 * @param run - Durable Run before result mutation.
 * @param round - Model round that owns the tool call.
 * @param callId - Provider tool-call identity.
 * @returns `ACTION_REJECTED` for a human rejection, otherwise `TOOL_COMPLETED`.
 */
export function toolCheckpointEventType(
  run: DurableRun,
  round: number,
  callId: string,
): string {
  const action = actionForTool(run, round, callId);
  return action?.authorization?.mode === 'human'
    && action.authorization.status === 'rejected'
    ? 'ACTION_REJECTED'
    : 'TOOL_COMPLETED';
}

/**
 * Commits one tool result, its optional Action resolution, evidence, progress, and budget charge.
 *
 * @param run - Mutable Durable Run owned by the current claim.
 * @param now - Transaction timestamp used by every fact created in the checkpoint.
 * @param input - Tool-call identity and complete durable result.
 * @returns Audit payload for the selected tool checkpoint event.
 */
export function commitToolCheckpoint(
  run: DurableRun,
  now: string,
  input: ToolCheckpointCommit,
): Record<string, unknown> {
  const { round, callId, result } = input;
  const checkpoint = activeModelRound(run, round);
  const calls = checkpoint.response.toolCalls;
  if (!calls.some((call) => call.id === callId)) {
    throw runTransitionError(run, `tool call ${callId} does not belong to round ${round}`);
  }
  if (
    checkpoint.plan
    && (
      checkpoint.plan.kind !== 'actions'
      || !checkpoint.plan.actions.some((action) => action.callId === callId)
    )
  ) {
    throw runTransitionError(run, `tool call ${callId} cannot complete outside an action plan`);
  }
  if (checkpoint.toolResults[callId]) {
    throw runTransitionError(run, `tool call ${callId} is already completed`);
  }
  applyRunBudgetCharge(run, result.budgetCharge ?? {});
  const action = actionForTool(run, round, callId);
  if (action && !result.action) {
    throw runTransitionError(run, `action ${action.id} requires an explicit result`);
  }
  if (!action && result.action) {
    throw runTransitionError(run, `tool call ${callId} has no prepared action`);
  }
  if (action && result.action) {
    if (result.action.actionId !== action.id) {
      throw runTransitionError(
        run,
        `action result ${result.action.actionId} does not match ${action.id}`,
      );
    }
    if (!canResolveAction(action.status, result.action.status)) {
      throw runTransitionError(
        run,
        `action ${action.id} cannot move from ${action.status} to ${result.action.status}`,
      );
    }
    const wasAwaitingApproval = action.status === 'awaiting_approval';
    action.status = result.action.status;
    if (
      wasAwaitingApproval
      && result.action.status === 'cancelled'
      && action.authorization?.mode === 'human'
    ) {
      action.authorization.status = 'rejected';
      action.authorization.decidedAt = now;
      if (
        run.wait?.kind === 'approval'
        && run.wait.actionId === action.id
        && run.wait.requestId === action.authorization.requestId
      ) delete run.wait;
    }
    action.auditRecorded = result.action.auditRecorded;
    action.resolutionSummary = result.action.summary;
    action.updatedAt = now;
  }
  const planned = checkpoint.plan?.kind === 'actions'
    ? checkpoint.plan.actions.find((candidate) => candidate.callId === callId)
    : undefined;
  let taskEvidence: DurableTaskEvidence | undefined;
  let content = result.content;
  if (result.taskEvidence) {
    const problem = taskEvidenceInputProblem(
      run,
      round,
      callId,
      planned,
      action,
      result,
    );
    if (problem) throw runTransitionError(run, `cannot commit task evidence: ${problem}`);
    const id = durableTaskEvidenceId(run.id, round, callId);
    taskEvidence = {
      id,
      kind: result.taskEvidence.kind,
      round,
      toolCallId: callId,
      observedAt: now,
      observationDigest: durableFactDigest(normalizeProgressFact(result.content)),
      urlDigest: result.taskEvidence.urlDigest,
      structureDigest: result.taskEvidence.structureDigest,
      ...(result.taskEvidence.kind === 'browser_observation'
        ? { command: [...result.taskEvidence.command] }
        : { actionId: result.taskEvidence.actionId }),
    };
    content = `${content}\n\n${taskEvidenceMarker(id)}`;
  }
  checkpoint.toolResults[callId] = {
    content,
    completedAt: now,
    ...(result.evidencePack ? { evidencePack: result.evidencePack } : {}),
    ...(taskEvidence ? { taskEvidence } : {}),
    ...(result.synthetic ? { synthetic: true } : {}),
  };
  run.trajectory = cloneDurableTrajectory(result.trajectory);
  let roundClosed = false;

  if (result.action?.status === 'recovery_required') {
    completeSiblingCalls(
      checkpoint,
      now,
      'This tool call was not executed because an earlier write requires recovery.',
    );
    const actionIds = pendingSideEffectActionIds(run);
    if (actionIds.length === 0) {
      throw runTransitionError(run, 'recovery-required result has no pending side-effect Action');
    }
    run.phase = 'projecting_session';
    run.pendingTerminal = {
      resolution: {
        kind: 'outcome_unknown',
        code: 'unreconciled_side_effect',
        summary: result.action.summary,
        actionIds: actionIds as [string, ...string[]],
      },
    };
    roundClosed = true;
  } else if (calls.every((call) => checkpoint.toolResults[call.id])) {
    run.phase = 'ready_for_model';
    run.round = round + 1;
    roundClosed = true;
  }
  const progress = roundClosed
    ? recordDurableRoundProgress(run, checkpoint, now)
    : undefined;
  if (progress && run.phase === 'ready_for_model') applyProgressStop(run, now);

  return {
    logicalStepId: `tool:${round}:${callId}`,
    eventRound: round,
    callId,
    ...(result.action
      ? {
          actionId: result.action.actionId,
          actionStatus: result.action.status,
        }
      : {}),
    ...(progress ? { progress: progressPayload(run, progress) } : {}),
    ...(result.budgetCharge
      ? { budgetCharge: result.budgetCharge, budgetUsage: run.budget.usage }
      : {}),
    result: checkpoint.toolResults[callId],
  };
}

/**
 * Returns the active model round available for ordinary tool execution.
 *
 * @param run - Durable Run being dispatched.
 * @param round - Expected active model round.
 * @returns Matching model checkpoint.
 */
export function activeModelRound(run: DurableRun, round: number): DurableModelRound {
  if (run.completion?.status === 'checking') {
    throw runTransitionError(
      run,
      `completion ${run.completion.id} must resolve before tool dispatch`,
    );
  }
  return dispatchModelRound(run, round);
}

/**
 * Returns a model round whose Run cursor is currently dispatching tools.
 *
 * @param run - Durable Run being dispatched.
 * @param round - Expected active model round.
 * @returns Matching model checkpoint.
 */
export function dispatchModelRound(run: DurableRun, round: number): DurableModelRound {
  if (run.phase !== 'dispatching_tools' || run.round !== round) {
    throw runTransitionError(run, `round ${round} is not dispatching tools`);
  }
  const checkpoint = run.rounds.find((candidate) => candidate.round === round);
  if (!checkpoint) throw runTransitionError(run, `round ${round} has no model checkpoint`);
  return checkpoint;
}

/**
 * Returns the Durable Action owned by a model tool call, when one exists.
 *
 * @param run - Durable Run containing prepared Actions.
 * @param round - Model round that owns the call.
 * @param toolCallId - Provider tool-call identity.
 * @returns Matching Action, or `undefined` for a read-only call.
 */
export function actionForTool(
  run: DurableRun,
  round: number,
  toolCallId: string,
): DurableAction | undefined {
  return Object.values(run.actions).find(
    (action) => action.round === round && action.toolCallId === toolCallId,
  );
}

/**
 * Returns whether an Action's owning tool result is already committed.
 *
 * @param run - Durable Run containing model checkpoints.
 * @param action - Action whose owning call is inspected.
 * @returns Whether the result is present in its model checkpoint.
 */
export function hasToolResult(run: DurableRun, action: DurableAction): boolean {
  return Boolean(
    run.rounds.find((round) => round.round === action.round)?.toolResults[action.toolCallId],
  );
}

/**
 * Commits the same synthetic terminal result to every unfinished sibling call.
 *
 * @param checkpoint - Model checkpoint containing sibling calls.
 * @param now - Completion timestamp shared by the synthetic results.
 * @param content - Explanation stored for each unfinished call.
 * @returns Nothing.
 */
export function completeSiblingCalls(
  checkpoint: DurableModelRound,
  now: string,
  content: string,
): void {
  for (const call of checkpoint.response.toolCalls) {
    if (checkpoint.toolResults[call.id]) continue;
    checkpoint.toolResults[call.id] = {
      content,
      completedAt: now,
      synthetic: true,
    };
  }
}

/**
 * Creates the stable state-aware error shared by Run checkpoint transitions.
 *
 * @param run - Durable Run whose cursor rejected the transition.
 * @param message - Transition-specific failure description.
 * @returns State-aware checkpoint error.
 */
export function runTransitionError(run: DurableRun, message: string): RunCheckpointError {
  return new RunCheckpointError(
    `Run ${run.id} ${message} from ${run.lifecycle}/${run.phase} at round ${run.round}.`,
  );
}

/**
 * Renders one durable progress update into an audit-event payload.
 *
 * @param run - Durable Run containing cumulative progress state.
 * @param round - Progress record produced for the closing round.
 * @returns Stable audit-event payload.
 */
export function progressPayload(
  run: DurableRun,
  round: DurableProgressRound,
): Record<string, unknown> {
  return {
    observedFactDigests: [...round.observedFactDigests],
    novelFactDigests: [...round.novelFactDigests],
    attemptDigest: round.attemptDigest,
    frontierDigest: round.frontierDigest,
    consecutiveNoProgressRounds: run.progress.consecutiveNoProgressRounds,
    ...(run.progress.terminal ? { terminal: { ...run.progress.terminal } } : {}),
  };
}

/**
 * Applies a durable no-progress or livelock stop to the Run cursor.
 *
 * @param run - Durable Run whose progress state is inspected and mutated.
 * @param detectedAt - Timestamp recorded if a stop is selected.
 * @returns Nothing.
 */
export function applyProgressStop(run: DurableRun, detectedAt: string): void {
  const stop = durableProgressStop(run.progress);
  if (!stop) return;
  run.progress.terminal = {
    reason: stop.reason,
    round: stop.round,
    detectedAt,
  };
  run.phase = 'projecting_session';
  run.pendingTerminal = {
    resolution: {
      kind: 'failed',
      code: stop.reason,
      summary: stop.summary,
    },
  };
}

/**
 * Returns a detached copy of trajectory input before attaching it to Run state.
 *
 * @param trajectory - Browser trajectory supplied by the tool result.
 * @returns Deeply detached trajectory with the same persisted shape.
 */
export function cloneDurableTrajectory(
  trajectory: CommitToolResultInput['trajectory'],
): CommitToolResultInput['trajectory'] {
  return JSON.parse(JSON.stringify(trajectory)) as CommitToolResultInput['trajectory'];
}

function canResolveAction(
  from: DurableActionStatus,
  to: Extract<DurableActionStatus, 'verified' | 'failed' | 'cancelled' | 'recovery_required'>,
): boolean {
  if (from === 'intent_committed') return to === 'cancelled' || to === 'recovery_required';
  if (from === 'awaiting_approval' || from === 'authorized') {
    return to === 'cancelled' || to === 'recovery_required';
  }
  return (from === 'dispatching' || from === 'unknown') && isResolvedAction(to);
}

/**
 * Returns whether an Action status has reached a stable resolution.
 *
 * @param status - Current Durable Action status.
 * @returns Whether no further ordinary dispatch transition is expected.
 */
export function isResolvedAction(status: DurableActionStatus): boolean {
  return status === 'verified'
    || status === 'failed'
    || status === 'cancelled'
    || status === 'recovery_required';
}

function rejectedPlanToolResult(
  plan: Extract<DurableActionPlan, { kind: 'rejected' }>,
): string {
  return `PLAN_REJECTED (${plan.code}): ${plan.message} `
    + 'No tool call in this model response was executed. Submit one corrected plan.';
}

function toolStepKey(round: number, callId: string): string {
  return `${round}:${callId}`;
}

function taskEvidenceInputProblem(
  run: DurableRun,
  round: number,
  callId: string,
  planned: DurablePlannedAction | undefined,
  action: DurableAction | undefined,
  result: CommitToolResultInput,
): string | undefined {
  const evidence = result.taskEvidence;
  if (!evidence) return undefined;
  if (result.synthetic) return 'synthetic tool results cannot be evidence';
  if (!planned) return 'the tool call has no executable normalized action';
  if (
    !isDurableFactDigest(evidence.urlDigest)
    || !isDurableFactDigest(evidence.structureDigest)
    || !normalizeProgressFact(result.content)
  ) return 'the evidence has no valid external observation digest';

  if (evidence.kind === 'browser_observation') {
    if (
      action
      || result.action
      || planned.invocation.kind !== 'browser'
      || !isTaskEvidenceBrowserCommand(evidence.command)
      || !sameOrderedStrings(evidence.command, planned.invocation.command)
    ) return 'browser evidence is not bound to the persisted read invocation';
    return undefined;
  }

  const expectedId = durableActionId(run.id, round, callId);
  if (
    !action
    || action.id !== expectedId
    || evidence.actionId !== expectedId
    || result.action?.status !== 'verified'
    || result.action.auditRecorded !== true
    || action.status !== 'verified'
    || action.auditRecorded !== true
  ) return 'Action evidence is not bound to a verified and audited durable Action';
  return undefined;
}
