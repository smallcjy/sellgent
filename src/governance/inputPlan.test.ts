import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClarificationBatches, recordBatchAnswers } from './clarification.js';
import { buildInputPlan, InputPlanValidationError, type RedactedPlanningContext } from './inputPlan.js';
import { GovernanceGraph } from './graph.js';
import { ValueDecisionService } from './valueDecisionService.js';

function context(): RedactedPlanningContext {
  return {
    taskId: 'task-1',
    sources: [{ sourceId: 'source-1', revision: 'revision-1' }],
    graph: new GovernanceGraph(),
    registeredDerivationRuleIds: new Set(['sum-tax']),
  };
}
function entry(overrides: Record<string, unknown> = {}) {
  return {
    semanticInputId: 'price', semanticName: 'Sale price', purpose: 'Set the offer price',
    resolutionType: 'extract', sourceRefs: [{ sourceId: 'source-1', revision: 'revision-1' }], dependencyRefs: [],
    responsibleActor: 'system', status: 'resolved', revision: 0, sensitivity: 'ordinary', anomalies: [], ...overrides,
  };
}

test('buildInputPlan validates semantic facts and registered deterministic derivations', () => {
  const plan = buildInputPlan(context(), [entry(), entry({ semanticInputId: 'taxed-price', semanticName: 'Taxed price', resolutionType: 'derive', derivationRuleId: 'sum-tax' })]);
  assert.equal(plan[0].resolutionType, 'extract');
  assert.equal(plan[1].resolutionType, 'derive');
  assert.equal(Object.isFrozen(plan), true);
  assert.throws(() => buildInputPlan(context(), [entry({ resolutionType: 'derive', derivationRuleId: 'model-confidence' })]), InputPlanValidationError);
});

test('rejects source-free facts, wrong authority, secret plaintext, and execution-shaped output', () => {
  assert.throws(() => buildInputPlan(context(), [entry({ sourceRefs: [] })]), InputPlanValidationError);
  assert.throws(() => buildInputPlan(context(), [entry({ responsibleActor: 'agent' })]), InputPlanValidationError);
  assert.throws(() => buildInputPlan(context(), [entry({ purpose: 'Authorization: Bearer UNIQUE_SECRET_PROBE_123456' })]), InputPlanValidationError);
  assert.throws(() => buildInputPlan(context(), [entry({ steps: ['click save'] })]), InputPlanValidationError);
  assert.throws(() => buildInputPlan(context(), [entry({ selectors: ['#save'] })]), InputPlanValidationError);
});

test('proposal remains unresolved authority and draft edits create proposal revisions only', () => {
  const graph = new GovernanceGraph();
  const service = new ValueDecisionService(graph, 'task-1');
  const proposal = service.recordProposalRevision({ semanticInputId: 'description', expectedRevision: 0, value: 'draft one' });
  assert.equal(proposal.ok, true);
  assert.equal(graph.current('description', 'value_decision'), undefined);
  const edited = service.recordProposalRevision({ semanticInputId: 'description', expectedRevision: 1, value: 'draft two' });
  assert.equal(edited.ok, true);
  assert.equal(graph.current('description', 'proposal')?.revision, 2);
  assert.equal(graph.current('description', 'value_decision'), undefined);
});

test('clarification batches are presentation-only and accept only independently answered entries', () => {
  const plan = buildInputPlan(context(), [
    entry({ semanticInputId: 'price', resolutionType: 'conflict', responsibleActor: 'current_user', status: 'unresolved', anomalies: ['conflict'] }),
    entry({ semanticInputId: 'shipping', semanticName: 'Shipping', resolutionType: 'missing', responsibleActor: 'current_user', status: 'unresolved', anomalies: ['missing'] }),
  ]);
  const batches = createClarificationBatches(plan);
  assert.equal(batches.length, 2);
  const calls: string[] = [];
  recordBatchAnswers(batches[0], { price: { expectedRevision: 0, decision: 'supply', value: 10 } }, { kind: 'current_user', actorId: 'user-1' }, { recordExplicitUserDecision: input => calls.push(input.semanticInputId) });
  assert.deepEqual(calls, ['price']);
});

test('only current-user CAS decisions create independent value decisions', () => {
  const graph = new GovernanceGraph();
  const service = new ValueDecisionService(graph, 'task-1');
  const first = service.recordExplicitUserDecision({ semanticInputId: 'price', expectedRevision: 0, decision: 'supply', value: 12 }, { kind: 'current_user', actorId: 'user-1' });
  assert.equal(first.ok, true);
  const conflict = service.recordExplicitUserDecision({ semanticInputId: 'price', expectedRevision: 0, decision: 'replace', value: 13 }, { kind: 'current_user', actorId: 'user-1' });
  assert.deepEqual(conflict, { ok: false, reason: 'revision_conflict' });
  assert.throws(() => service.recordExplicitUserDecision({ semanticInputId: 'title', expectedRevision: 0, decision: 'supply', value: 'x' }, { kind: 'agent', actorId: 'agent-1' } as never));
});

test('sensitive and prohibited inputs cannot resolve or leak inline', () => {
  assert.throws(() => buildInputPlan(context(), [entry({ resolutionType: 'sensitive', responsibleActor: 'current_user', status: 'resolved', sensitivity: 'secret' })]), InputPlanValidationError);
  assert.throws(() => buildInputPlan(context(), [entry({ resolutionType: 'prohibited', responsibleActor: 'system', status: 'unresolved', sensitivity: 'prohibited', purpose: 'password=UNIQUE_SECRET_PROBE_123456' })]), InputPlanValidationError);
});
