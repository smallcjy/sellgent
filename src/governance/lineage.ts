import { createHash } from 'node:crypto';
import type { ArtifactRef } from './artifacts.js';

export type ActionAttemptTransportStatus = 'issued' | 'known_failed' | 'unknown';
export type VerificationVerdict = 'satisfied' | 'not_satisfied' | 'indeterminate' | 'known_failed' | 'transport_unknown';
export type GovernedTerminalOutcome =
  | { readonly status: 'success'; readonly actionId: string; readonly evidenceId: string }
  | { readonly status: 'failure'; readonly actionId: string; readonly reasonCode: string; readonly evidenceId: string }
  | { readonly status: 'unknown'; readonly actionId: string; readonly reasonCode: string }
  | { readonly status: 'recovery_required'; readonly actionId: string; readonly evidenceId: string; readonly reasonCode: 'human_intervention' | 'control_state_invalid'; readonly detail: string };

export interface GovernanceLineageRefs {
  readonly taskId: string;
  readonly semanticInputIds: readonly string[];
  readonly sourceRevisionIds: readonly string[];
  readonly artifactRefs: readonly ArtifactRef[];
  readonly valueDecisionRefs: readonly ArtifactRef[];
  readonly sourceRefreshId: string;
  readonly targetReviewId: string;
  readonly gateDecisionId: string;
  readonly writeAuthorizationId: string;
}

export interface ActionIntent {
  readonly recordType: 'action_intent';
  readonly intentId: string;
  readonly actionId: string;
  readonly taskId: string;
  readonly bindingDigest: string;
  readonly lineage: GovernanceLineageRefs;
  readonly reasonCode: string;
  readonly safeSummary: string;
}

export interface ActionAttempt {
  readonly recordType: 'action_attempt';
  readonly attemptId: string;
  readonly intentId: string;
  readonly actionId: string;
  readonly taskId: string;
  readonly transportStatus: ActionAttemptTransportStatus;
  readonly mayHaveChangedExternalState: boolean;
  readonly reasonCode: string;
}

export interface VerificationEvidence {
  readonly recordType: 'verification_evidence';
  readonly evidenceId: string;
  readonly intentId: string;
  readonly attemptId: string;
  readonly actionId: string;
  readonly taskId: string;
  readonly verdict: VerificationVerdict;
  readonly reasonCode: string;
  readonly expectedDigest?: string;
  readonly actualDigest?: string;
}

export interface GovernedTerminal {
  readonly recordType: 'governed_terminal';
  readonly terminalId: string;
  readonly intentId: string;
  readonly attemptId: string;
  readonly evidenceId: string;
  readonly actionId: string;
  readonly taskId: string;
  readonly outcome: GovernedTerminalOutcome;
  readonly lineageDigest: string;
  readonly reasonCode: string;
  readonly safeSummary: string;
}

export class GovernanceLineageError extends Error {
  constructor(readonly code: 'incomplete_intent' | 'missing_parent' | 'wrong_task' | 'lineage_cycle' | 'evidence_mismatch' | 'invalid_outcome', message: string) {
    super(message);
    this.name = 'GovernanceLineageError';
  }
}

export interface StagedLineageCommit {
  readonly terminal: GovernedTerminal;
  readonly intent: ActionIntent;
  readonly attempt: ActionAttempt;
  readonly evidence: VerificationEvidence;
}

/** Current-task, process-local reverse lineage. Durable JSONL remains the audit source. */
export class GovernanceLineage {
  private readonly intents = new Map<string, ActionIntent>();
  private readonly staged = new Map<string, StagedLineageCommit>();
  private readonly committed = new Map<string, StagedLineageCommit>();

  append(intent: ActionIntent): void {
    this.validateIntent(intent);
    if (this.intents.has(intent.intentId)) throw new GovernanceLineageError('lineage_cycle', 'Intent identifiers must be unique');
    this.intents.set(intent.intentId, freezeIntent(intent));
  }

  stageComplete(intent: ActionIntent, attempt: ActionAttempt, evidence: VerificationEvidence, outcome: GovernedTerminalOutcome): StagedLineageCommit {
    const parent = this.intents.get(intent.intentId);
    if (!parent) throw new GovernanceLineageError('incomplete_intent', 'Intent was not durably accepted into current lineage');
    this.assertSameIntent(parent, attempt, evidence);
    this.assertEvidence(attempt, evidence, outcome);
    const terminal = Object.freeze({
      recordType: 'governed_terminal' as const,
      terminalId: `terminal-${attempt.attemptId}`,
      intentId: parent.intentId,
      attemptId: attempt.attemptId,
      evidenceId: evidence.evidenceId,
      actionId: parent.actionId,
      taskId: parent.taskId,
      outcome,
      lineageDigest: digestLineage(parent, attempt, evidence, outcome),
      reasonCode: outcome.status === 'success' ? 'externally_verified' : outcome.reasonCode,
      safeSummary: outcome.status,
    });
    const staged: StagedLineageCommit = Object.freeze({ terminal, intent: parent, attempt: Object.freeze({ ...attempt }), evidence: Object.freeze({ ...evidence }) });
    this.staged.set(parent.intentId, staged);
    return staged;
  }

  commitStaged(staged: StagedLineageCommit): void {
    if (this.staged.get(staged.intent.intentId) !== staged) throw new GovernanceLineageError('incomplete_intent', 'Only a staged complete lineage can be committed');
    this.staged.delete(staged.intent.intentId);
    this.committed.set(staged.intent.intentId, staged);
  }

  discardStagedAndMarkControlInvalid(intentId: string): void {
    this.staged.delete(intentId);
  }

  incompleteIntentIds(): readonly string[] {
    return [...this.intents.keys()].filter(id => !this.committed.has(id));
  }

  explainValue(intentId: string): readonly string[] {
    const intent = this.intents.get(intentId);
    return intent ? [...intent.lineage.valueDecisionRefs.map(ref => `${ref.artifactId}@${ref.revision}`), ...intent.lineage.sourceRevisionIds] : [];
  }

  explainWrite(intentId: string): readonly string[] {
    const committed = this.committed.get(intentId);
    const intent = this.intents.get(intentId);
    if (!intent) return [];
    return [intent.lineage.targetReviewId, intent.lineage.gateDecisionId, intent.lineage.writeAuthorizationId,
      ...(committed ? [committed.attempt.attemptId, committed.evidence.evidenceId] : [])];
  }

  private validateIntent(intent: ActionIntent): void {
    const refs = intent.lineage;
    if (!intent.intentId || !intent.actionId || !intent.taskId || !intent.bindingDigest || !intent.safeSummary ||
      !refs.sourceRefreshId || !refs.targetReviewId || !refs.gateDecisionId || !refs.writeAuthorizationId ||
      refs.taskId !== intent.taskId || refs.valueDecisionRefs.length === 0) {
      throw new GovernanceLineageError('incomplete_intent', 'Action intent is missing mandatory authority lineage');
    }
    const ids = new Set<string>();
    for (const id of [intent.intentId, intent.actionId, ...refs.semanticInputIds, ...refs.sourceRevisionIds, refs.sourceRefreshId, refs.targetReviewId, refs.gateDecisionId, refs.writeAuthorizationId]) {
      if (!id || ids.has(id)) throw new GovernanceLineageError('lineage_cycle', 'Lineage identifiers must be non-empty and acyclic');
      ids.add(id);
    }
  }

  private assertSameIntent(intent: ActionIntent, attempt: ActionAttempt, evidence: VerificationEvidence): void {
    if (attempt.intentId !== intent.intentId || evidence.intentId !== intent.intentId || evidence.attemptId !== attempt.attemptId) {
      throw new GovernanceLineageError('missing_parent', 'Attempt and evidence must name their direct lineage parents');
    }
    if (attempt.taskId !== intent.taskId || evidence.taskId !== intent.taskId || attempt.actionId !== intent.actionId || evidence.actionId !== intent.actionId) {
      throw new GovernanceLineageError('wrong_task', 'Lineage records must remain in one task and action');
    }
    if (attempt.attemptId === attempt.intentId || evidence.evidenceId === evidence.attemptId || evidence.evidenceId === evidence.intentId) {
      throw new GovernanceLineageError('lineage_cycle', 'Lineage records cannot reference themselves');
    }
  }

  private assertEvidence(attempt: ActionAttempt, evidence: VerificationEvidence, outcome: GovernedTerminalOutcome): void {
    if (outcome.actionId !== attempt.actionId || ('evidenceId' in outcome && outcome.evidenceId !== evidence.evidenceId)) {
      throw new GovernanceLineageError('evidence_mismatch', 'Terminal outcome must reference the staged action and evidence');
    }
    const expected: Record<'success' | 'failure' | 'unknown' | 'recovery_required', readonly VerificationVerdict[]> = {
      success: ['satisfied'], failure: ['not_satisfied', 'known_failed'], unknown: ['indeterminate', 'transport_unknown'], recovery_required: ['transport_unknown'],
    };
    if (!expected[outcome.status].includes(evidence.verdict)) throw new GovernanceLineageError('evidence_mismatch', 'Evidence verdict cannot support terminal outcome');
    if (attempt.transportStatus === 'known_failed' && evidence.verdict !== 'known_failed') throw new GovernanceLineageError('evidence_mismatch', 'Known failed transport requires known-failed evidence');
    if (attempt.transportStatus === 'unknown' && evidence.verdict !== 'transport_unknown') throw new GovernanceLineageError('evidence_mismatch', 'Unknown transport requires transport-unknown evidence');
  }
}

export function classifyTerminalAppendFailure(attempt: Pick<ActionAttempt, 'mayHaveChangedExternalState'>): GovernedTerminalOutcome {
  return attempt.mayHaveChangedExternalState
    ? { status: 'unknown', actionId: '', reasonCode: 'audit_terminal_append_failed' }
    : { status: 'recovery_required', actionId: '', evidenceId: '', reasonCode: 'control_state_invalid', detail: 'audit_terminal_append_failed' };
}

function digestLineage(intent: ActionIntent, attempt: ActionAttempt, evidence: VerificationEvidence, outcome: GovernedTerminalOutcome): string {
  return createHash('sha256').update(JSON.stringify({ intentId: intent.intentId, bindingDigest: intent.bindingDigest, attemptId: attempt.attemptId, evidenceId: evidence.evidenceId, outcome })).digest('hex');
}

function freezeIntent(intent: ActionIntent): ActionIntent {
  return Object.freeze({ ...intent, lineage: Object.freeze({ ...intent.lineage, semanticInputIds: Object.freeze([...intent.lineage.semanticInputIds]), sourceRevisionIds: Object.freeze([...intent.lineage.sourceRevisionIds]), artifactRefs: Object.freeze(intent.lineage.artifactRefs.map(ref => Object.freeze({ ...ref }))), valueDecisionRefs: Object.freeze(intent.lineage.valueDecisionRefs.map(ref => Object.freeze({ ...ref }))) }) });
}
