import { durableActionPlanProblem } from './actionPlan.js';
import { completionEffectFrontier } from './completionFrontier.js';
import {
  completionPermitDigest,
  completionWitnessDigest,
  durableCompletionId,
  durableTaskEvidenceId,
  isTaskEvidenceBrowserCommand,
  taskEvidenceMarker,
} from './completionState.js';
import { durableFactDigest, durableIntentDigest } from './effectContract.js';
import {
  emptyDurableProgress,
  normalizeProgressFact,
} from './progressState.js';
import {
  applyRunBudgetCharge,
  durableRunBudgetProblem,
  emptyRunBudgetUsage,
} from './runBudget.js';
import {
  durableActionId,
  pendingSideEffectActionIds,
  RunCheckpointError,
  type DurableModelRound,
  type DurableRun,
  type DurableRunResolution,
  type DurableToolResult,
} from './run.js';

/**
 * @internal
 * @module run-snapshot
 *
 * Purpose: Own parsing, compatibility normalization, cloning, and integrity checks for Run snapshots.
 * Architecture: Pure Durable Run domain logic between serialized storage rows and checkpoint mutation.
 * Dependencies: Run contracts, normalized plans, evidence bindings, completion state, and budget rules.
 * Consumers: Durable Run persistence implementations.
 * Maintainer notes: Recovery normalization may add defaults but must never rewrite stored history implicitly.
 * Modification scenarios: Change this module when the persisted Run shape gains a compatible field.
 * Performance considerations: Validation is linear in recorded rounds, tool results, and Actions.
 * Known limitations: Only schema version 1 is currently accepted.
 */

/**
 * Parses, normalizes, and validates one persisted Durable Run snapshot.
 *
 * @param value - Raw serialized snapshot value supplied by persistence.
 * @returns A normalized Durable Run that is safe for recovery and mutation.
 *
 * @remarks
 * Schema-version-1 compatibility fields are normalized in memory so older Runs remain resumable
 * without rewriting their stored history.
 */
export function parseRunSnapshot(value: unknown): DurableRun {
  if (typeof value !== 'string') throw new RunCheckpointError('Run state row is missing JSON.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new RunCheckpointError('Run state row contains invalid JSON.');
  }
  if (
    !parsed
    || typeof parsed !== 'object'
    || !('schemaVersion' in parsed)
    || parsed.schemaVersion !== 1
    || !('id' in parsed)
    || typeof parsed.id !== 'string'
    || !('sessionId' in parsed)
    || typeof parsed.sessionId !== 'string'
    || (
      (!('lifecycle' in parsed) || typeof parsed.lifecycle !== 'string')
      && (!('status' in parsed) || typeof parsed.status !== 'string')
    )
    || !('phase' in parsed)
    || typeof parsed.phase !== 'string'
    || !('rounds' in parsed)
    || !Array.isArray(parsed.rounds)
  ) throw new RunCheckpointError('Run state row has an unsupported shape.');
  const legacyStatus = 'status' in parsed && typeof parsed.status === 'string'
    ? parsed.status
    : undefined;
  const hasExplicitLifecycle = 'lifecycle' in parsed;
  const run = parsed as unknown as DurableRun;
  if (!run.actions || typeof run.actions !== 'object' || Array.isArray(run.actions)) {
    run.actions = {};
  }
  if (!run.progress || typeof run.progress !== 'object' || Array.isArray(run.progress)) {
    run.progress = emptyDurableProgress();
  }
  if (!run.budget || typeof run.budget !== 'object' || Array.isArray(run.budget)) {
    run.budget = {
      limits: { activeTimeMs: 10 * 60 * 1000, providerTokens: 320_000 },
      usage: emptyRunBudgetUsage(),
    };
    for (const checkpoint of run.rounds) {
      applyRunBudgetCharge(run, { providerUsage: checkpoint.response.usage ?? null });
    }
  }
  for (const action of Object.values(run.actions)) {
    if (typeof action.intentDigest === 'string' && action.intentDigest.length > 0) continue;
    action.intentDigest = durableIntentDigest({
      verb: action.verb,
      pageDigest: action.pageDigest,
      ...(action.target ? { target: action.target } : {}),
      effect: action.reconciliation,
    });
  }
  const persistedTerminal = run.pendingTerminal as unknown as {
    resolution?: DurableRunResolution;
    stopReason?: string;
    summary?: string;
  } | undefined;
  if (persistedTerminal?.stopReason && !persistedTerminal.resolution) {
    run.pendingTerminal = {
      resolution: legacyRunResolution(
        legacyStatus,
        persistedTerminal.stopReason,
        persistedTerminal.summary,
        run,
      ),
    };
  }
  if (run.lifecycle !== 'active' && run.lifecycle !== 'terminal') {
    run.lifecycle = legacyStatus === 'active' ? 'active' : 'terminal';
  }
  if (run.lifecycle === 'terminal' && !run.resolution) {
    run.resolution = run.pendingTerminal?.resolution
      ?? legacyRunResolution(legacyStatus, undefined, undefined, run);
  }
  if (run.lifecycle === 'active' && run.resolution) {
    if (hasExplicitLifecycle) {
      throw new RunCheckpointError(`Run ${run.id} is active but already has a terminal resolution.`);
    }
    delete run.resolution;
  }
  if (run.completion && !Array.isArray(run.completion.evidenceIds)) {
    run.completion.evidenceIds = [];
  }
  delete (run as unknown as { status?: string }).status;
  const evidenceIds = new Set<string>();
  for (const checkpoint of run.rounds) {
    if (!checkpoint.plan) continue;
    let problem: string | undefined;
    try {
      problem = durableActionPlanProblem(checkpoint.response, checkpoint.plan);
    } catch {
      problem = 'the normalized plan has an unsupported shape';
    }
    if (problem) {
      throw new RunCheckpointError(
        `Run ${run.id} round ${checkpoint.round} has an invalid normalized plan: ${problem}.`,
      );
    }
    for (const [callId, result] of Object.entries(checkpoint.toolResults)) {
      if (!result.taskEvidence) continue;
      const evidenceProblem = durableTaskEvidenceProblem(run, checkpoint, callId, result);
      if (evidenceProblem) {
        throw new RunCheckpointError(
          `Run ${run.id} round ${checkpoint.round} has invalid task evidence: ${evidenceProblem}.`,
        );
      }
      if (evidenceIds.has(result.taskEvidence.id)) {
        throw new RunCheckpointError(`Run ${run.id} repeats task evidence ${result.taskEvidence.id}.`);
      }
      evidenceIds.add(result.taskEvidence.id);
    }
  }
  const stateProblem = durableRunStateProblem(run);
  if (stateProblem) {
    throw new RunCheckpointError(`Run ${run.id} has an invalid resolution state: ${stateProblem}.`);
  }
  return run;
}

/**
 * Returns a detached copy of a Durable Run at a checkpoint boundary.
 *
 * @param run - Durable Run snapshot owned by persistence.
 * @returns A structurally detached snapshot safe for callers to consume.
 */
export function cloneRunSnapshot(run: DurableRun): DurableRun {
  return JSON.parse(JSON.stringify(run)) as DurableRun;
}

/**
 * Returns a detached copy of a terminal resolution before it enters mutable Run state.
 *
 * @param resolution - Kernel terminal resolution being committed.
 * @returns A detached durable resolution.
 */
export function cloneDurableRunResolution(
  resolution: DurableRunResolution,
): DurableRunResolution {
  return JSON.parse(JSON.stringify(resolution)) as DurableRunResolution;
}

/**
 * Compares two ordered string bindings without accepting reordering.
 *
 * @param left - First ordered binding.
 * @param right - Second ordered binding.
 * @returns Whether both sequences contain the same strings in the same order.
 */
export function sameOrderedStrings(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/**
 * Checks the canonical representation used for persisted fact digests.
 *
 * @param value - Candidate digest.
 * @returns Whether the value is a lowercase SHA-256 hexadecimal digest.
 */
export function isDurableFactDigest(value: string): boolean {
  return /^[a-f0-9]{64}$/.test(value);
}

function durableTaskEvidenceProblem(
  run: DurableRun,
  checkpoint: DurableModelRound,
  callId: string,
  result: DurableToolResult,
): string | undefined {
  const evidence = result.taskEvidence;
  if (!evidence) return undefined;
  const expectedId = durableTaskEvidenceId(run.id, checkpoint.round, callId);
  const marker = `\n\n${taskEvidenceMarker(expectedId)}`;
  if (
    result.synthetic
    || evidence.id !== expectedId
    || evidence.round !== checkpoint.round
    || evidence.toolCallId !== callId
    || typeof evidence.observedAt !== 'string'
    || !isDurableFactDigest(evidence.observationDigest)
    || !isDurableFactDigest(evidence.urlDigest)
    || !isDurableFactDigest(evidence.structureDigest)
    || !result.content.endsWith(marker)
  ) return `evidence ${evidence.id} has an invalid durable binding`;

  const observation = result.content.slice(0, -marker.length);
  if (durableFactDigest(normalizeProgressFact(observation)) !== evidence.observationDigest) {
    return `evidence ${evidence.id} no longer matches its tool result`;
  }
  const planned = checkpoint.plan?.kind === 'actions'
    ? checkpoint.plan.actions.find((candidate) => candidate.callId === callId)
    : undefined;
  if (!planned) return `evidence ${evidence.id} has no normalized action`;

  if (evidence.kind === 'browser_observation') {
    if (
      planned.invocation.kind !== 'browser'
      || !evidence.command
      || evidence.actionId
      || !isTaskEvidenceBrowserCommand(evidence.command)
      || !sameOrderedStrings(evidence.command, planned.invocation.command)
    ) return `evidence ${evidence.id} has an invalid browser-read contract`;
    return undefined;
  }

  const action = evidence.actionId ? run.actions[evidence.actionId] : undefined;
  if (
    evidence.command
    || !action
    || action.id !== durableActionId(run.id, checkpoint.round, callId)
    || action.status !== 'verified'
    || action.auditRecorded !== true
  ) return `evidence ${evidence.id} has no verified audited Action`;
  return undefined;
}

function durableRunStateProblem(run: DurableRun): string | undefined {
  const budgetProblem = durableRunBudgetProblem(run);
  if (budgetProblem) return `budget ${budgetProblem}`;
  const completionProblem = durableCompletionStateProblem(run);
  if (completionProblem) return `completion ${completionProblem}`;
  const pendingProblem = run.pendingTerminal
    ? durableResolutionProblem(run.pendingTerminal.resolution)
    : undefined;
  if (pendingProblem) return `pending terminal ${pendingProblem}`;
  const terminalProblem = run.resolution
    ? durableResolutionProblem(run.resolution)
    : undefined;
  if (terminalProblem) return `terminal ${terminalProblem}`;

  if (run.lifecycle === 'active') {
    if (run.resolution) return 'an active Run cannot carry a terminal resolution';
    if (run.pendingTerminal && run.phase !== 'projecting_session') {
      return 'a pending terminal resolution requires the projecting_session phase';
    }
  } else {
    if (!run.resolution) return 'a terminal Run requires exactly one resolution';
    if (run.wait) return 'a terminal Run cannot remain suspended';
    if (
      run.pendingTerminal
      && JSON.stringify(run.pendingTerminal.resolution) !== JSON.stringify(run.resolution)
    ) {
      return 'the terminal resolution differs from its pending projection fact';
    }
  }

  const resolution = run.resolution ?? run.pendingTerminal?.resolution;
  if (!resolution) return undefined;
  const pendingActionIds = pendingSideEffectActionIds(run);
  if (resolution.kind !== 'outcome_unknown') {
    return pendingActionIds.length > 0
      ? `${resolution.kind} hides pending side-effect Actions ${pendingActionIds.join(', ')}`
      : undefined;
  }

  const knownActionIds = knownSideEffectActionIds(run);
  const unknownIds = new Set(resolution.actionIds);
  const unknownAction = resolution.actionIds.find((id) => !knownActionIds.has(id));
  if (unknownAction) return `OUTCOME_UNKNOWN references an Action outside this Run: ${unknownAction}`;
  const uncoveredAction = pendingActionIds.find((id) => !unknownIds.has(id));
  return uncoveredAction
    ? `OUTCOME_UNKNOWN omits pending side-effect Action ${uncoveredAction}`
    : undefined;
}

function durableCompletionStateProblem(run: DurableRun): string | undefined {
  const candidate = run.completion;
  if (!candidate || (candidate.source !== 'complete_task' && candidate.source !== 'report_blocked')) {
    return undefined;
  }
  if (
    candidate.id !== durableCompletionId(run.id, candidate.round, candidate.toolCallId)
    || !candidate.toolCallId
    || !candidate.summary.trim()
    || !sameOrderedStrings(candidate.evidenceIds, [...new Set(candidate.evidenceIds)].sort())
    || (candidate.source === 'complete_task') !== (candidate.outcome === 'done')
    || (candidate.source === 'report_blocked') !== (candidate.outcome === 'blocked')
    || (candidate.outcome === 'done' && candidate.evidenceIds.length === 0)
    || (candidate.outcome === 'blocked' && candidate.evidenceIds.length > 0)
  ) return 'candidate does not match the explicit control protocol';

  if (candidate.status === 'checking') {
    return candidate.witness || candidate.permit
      ? 'a checking candidate already carries Gate authority'
      : undefined;
  }
  if (candidate.status === 'rejected') {
    return candidate.witness || candidate.permit || !candidate.reason?.trim()
      ? 'a rejected candidate carries authority or lacks a reason'
      : undefined;
  }
  if (candidate.status !== 'verified' || !candidate.permit) {
    return 'candidate has an unsupported resolution state';
  }

  const permit = candidate.permit;
  const actionIds = Object.values(run.actions)
    .sort((left, right) => left.round - right.round || left.id.localeCompare(right.id))
    .map((action) => action.id);
  const binding = {
    runId: permit.runId,
    generation: permit.generation,
    candidateId: permit.candidateId,
    outcome: permit.outcome,
    evidenceIds: [...permit.evidenceIds],
    actionIds: [...permit.actionIds],
    ...(permit.witnessDigest ? { witnessDigest: permit.witnessDigest } : {}),
  };
  if (
    permit.runId !== run.id
    || permit.candidateId !== candidate.id
    || permit.outcome !== candidate.outcome
    || !sameOrderedStrings(permit.evidenceIds, candidate.evidenceIds)
    || !sameOrderedStrings(permit.actionIds, actionIds)
    || completionPermitDigest(binding) !== permit.digest
  ) return 'permit no longer matches its durable candidate';

  if (candidate.outcome === 'blocked') {
    return candidate.witness || permit.witnessDigest
      ? 'a blocked candidate carries a success witness'
      : undefined;
  }
  const witness = candidate.witness;
  if (
    !witness
    || witness.generation !== permit.generation
    || !isDurableFactDigest(witness.urlDigest)
    || !isDurableFactDigest(witness.structureDigest)
    || !sameOrderedStrings(witness.evidenceIds, candidate.evidenceIds)
    || !sameOrderedStrings(
      witness.actionIds,
      completionEffectFrontier(run).map((action) => action.id),
    )
    || !permit.witnessDigest
    || completionWitnessDigest({
      urlDigest: witness.urlDigest,
      structureDigest: witness.structureDigest,
      actionIds: [...witness.actionIds],
      evidenceIds: [...witness.evidenceIds],
    }) !== permit.witnessDigest
  ) return 'success witness no longer matches its permit';
  return undefined;
}

function durableResolutionProblem(resolution: unknown): string | undefined {
  if (!resolution || typeof resolution !== 'object' || !('kind' in resolution)) {
    return 'has an unsupported shape';
  }
  const candidate = resolution as Record<string, unknown>;
  if (
    candidate.kind !== 'succeeded'
    && (typeof candidate.summary !== 'string' || candidate.summary.trim().length === 0)
  ) return 'requires a non-empty summary';

  switch (candidate.kind) {
    case 'responded':
      return undefined;
    case 'succeeded':
      return candidate.summary === undefined || typeof candidate.summary === 'string'
        ? undefined
        : 'has a non-string success summary';
    case 'blocked':
      return isBlockedCode(candidate.code) ? undefined : 'has an unsupported blocked code';
    case 'failed':
      return isFailureCode(candidate.code) ? undefined : 'has an unsupported failure code';
    case 'cancelled':
      return candidate.code === 'user_cancelled' ? undefined : 'has an unsupported cancellation code';
    case 'outcome_unknown': {
      if (candidate.code !== 'unreconciled_side_effect') {
        return 'has an unsupported unknown-outcome code';
      }
      if (!Array.isArray(candidate.actionIds) || candidate.actionIds.length === 0) {
        return 'requires at least one Action ID';
      }
      if (candidate.actionIds.some((id) => typeof id !== 'string' || id.trim() !== id || !id)) {
        return 'contains an invalid Action ID';
      }
      const normalized = [...new Set(candidate.actionIds)].sort();
      return sameOrderedStrings(candidate.actionIds, normalized)
        ? undefined
        : 'Action IDs must be unique and sorted';
    }
    default:
      return 'has an unsupported resolution kind';
  }
}

function knownSideEffectActionIds(run: DurableRun): Set<string> {
  const ids = new Set(Object.keys(run.actions));
  for (const checkpoint of run.rounds) {
    if (checkpoint.plan?.kind !== 'actions') continue;
    for (const planned of checkpoint.plan.actions) {
      if (planned.contract.risk === 'gated_write') {
        ids.add(durableActionId(run.id, checkpoint.round, planned.callId));
      }
    }
  }
  return ids;
}

function isBlockedCode(value: unknown): boolean {
  return value === 'model_reported_external_blocker'
    || value === 'template_unavailable'
    || value === 'run_unavailable'
    || value === 'incompatible_recovery'
    || value === 'recovery_policy';
}

function isFailureCode(value: unknown): boolean {
  return value === 'max_rounds'
    || value === 'context_budget'
    || value === 'active_time_budget'
    || value === 'provider_token_budget'
    || value === 'provider_usage_unavailable'
    || value === 'money_budget'
    || value === 'browser_command_interrupted'
    || value === 'no_progress'
    || value === 'livelock'
    || value === 'internal_error';
}

function legacyRunResolution(
  legacyStatus: string | undefined,
  stopReason: string | undefined,
  summary: string | undefined,
  run: DurableRun,
): DurableRunResolution {
  const actionIds = pendingSideEffectActionIds(run);
  if (actionIds.length > 0) {
    return {
      kind: 'outcome_unknown',
      code: 'unreconciled_side_effect',
      summary: summary?.trim() || 'A legacy run contains a side effect that has not been reconciled.',
      actionIds: actionIds as [string, ...string[]],
    };
  }
  if (stopReason === 'done' || legacyStatus === 'completed') {
    return { kind: 'succeeded', ...(summary ? { summary } : {}) };
  }
  if (stopReason === 'blocked' || legacyStatus === 'blocked') {
    return {
      kind: 'blocked',
      code: 'model_reported_external_blocker',
      summary: summary?.trim() || 'The legacy run recorded an external blocker.',
    };
  }
  if (stopReason === 'aborted' || legacyStatus === 'aborted') {
    return {
      kind: 'cancelled',
      code: 'user_cancelled',
      summary: summary?.trim() || 'The legacy run was cancelled before an unresolved side effect existed.',
    };
  }
  return {
    kind: 'failed',
    code: stopReason === 'max_rounds' ? 'max_rounds' : 'internal_error',
    summary: summary?.trim() || 'The legacy run ended because the Kernel could not continue.',
  };
}
