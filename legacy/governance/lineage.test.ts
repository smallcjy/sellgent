import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { GovernanceLineage, GovernanceLineageError, type ActionAttempt, type ActionIntent, type VerificationEvidence } from './lineage.js';

function intent(overrides: Partial<ActionIntent> = {}): ActionIntent {
  return {
    recordType: 'action_intent', intentId: 'intent-1', actionId: 'action-1', taskId: 'task-1', bindingDigest: 'binding-digest', reasonCode: 'authorized', safeSummary: 'Update one approved target',
    lineage: {
      taskId: 'task-1', semanticInputIds: ['price'], sourceRevisionIds: ['source-1@1'], artifactRefs: [{ artifactId: 'source-1', revision: 1 }, { artifactId: 'decision-1', revision: 1 }],
      valueDecisionRefs: [{ artifactId: 'decision-1', revision: 1 }], sourceRefreshId: 'refresh-1', targetReviewId: 'target-1', gateDecisionId: 'gate-1', writeAuthorizationId: 'authorization-1',
    }, ...overrides,
  };
}
function attempt(overrides: Partial<ActionAttempt> = {}): ActionAttempt {
  return { recordType: 'action_attempt', attemptId: 'attempt-1', intentId: 'intent-1', actionId: 'action-1', taskId: 'task-1', transportStatus: 'issued', mayHaveChangedExternalState: true, reasonCode: 'issued', ...overrides };
}
function evidence(overrides: Partial<VerificationEvidence> = {}): VerificationEvidence {
  return { recordType: 'verification_evidence', evidenceId: 'evidence-1', intentId: 'intent-1', attemptId: 'attempt-1', actionId: 'action-1', taskId: 'task-1', verdict: 'satisfied', reasonCode: 'effect_observed', expectedDigest: 'expected', actualDigest: 'actual', ...overrides };
}

test('lineage stages and commits only complete verified action chains', () => {
  const lineage = new GovernanceLineage();
  const parent = intent();
  lineage.append(parent);
  const staged = lineage.stageComplete(parent, attempt(), evidence(), { status: 'success', actionId: 'action-1', evidenceId: 'evidence-1' });
  assert.equal(lineage.incompleteIntentIds().length, 1);
  lineage.commitStaged(staged);
  assert.deepEqual(lineage.incompleteIntentIds(), []);
  assert.deepEqual(lineage.explainValue('intent-1'), ['decision-1@1', 'source-1@1']);
  assert.deepEqual(lineage.explainWrite('intent-1'), ['target-1', 'gate-1', 'authorization-1', 'attempt-1', 'evidence-1']);
});

test('lineage rejects incomplete, cross-task, cyclic, and mismatched evidence', () => {
  const lineage = new GovernanceLineage();
  assert.throws(() => lineage.append(intent({ lineage: { ...intent().lineage, valueDecisionRefs: [] } })), (error: unknown) => error instanceof GovernanceLineageError && error.code === 'incomplete_intent');
  const parent = intent(); lineage.append(parent);
  assert.throws(() => lineage.stageComplete(parent, attempt({ taskId: 'task-2' }), evidence(), { status: 'success', actionId: 'action-1', evidenceId: 'evidence-1' }), (error: unknown) => error instanceof GovernanceLineageError && error.code === 'wrong_task');
  assert.throws(() => lineage.stageComplete(parent, attempt({ attemptId: 'intent-1' }), evidence({ attemptId: 'intent-1' }), { status: 'success', actionId: 'action-1', evidenceId: 'evidence-1' }), (error: unknown) => error instanceof GovernanceLineageError && error.code === 'lineage_cycle');
  assert.throws(() => lineage.stageComplete(parent, attempt(), evidence({ verdict: 'not_satisfied' }), { status: 'success', actionId: 'action-1', evidenceId: 'evidence-1' }), (error: unknown) => error instanceof GovernanceLineageError && error.code === 'evidence_mismatch');
});
