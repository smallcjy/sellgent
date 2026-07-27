import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BrowserVerifier } from './browserVerifier.js';
import { ExpectedEffectVerifierRegistry } from './registry.js';
import type { ActionAttempt, EphemeralVerificationComparator, ExpectedEffect, FreshBrowserObservation } from './types.js';

const target = { observationId: 'obs-1', documentGeneration: 'doc-1', nodeIdentity: 'node-1', targetToken: 'target-1', semanticFingerprint: 'textbox:price', pageDigest: 'page-1' };
const expectation: ExpectedEffect = { kind: 'field_value_equals', semanticTarget: 'price', expectedValueRef: { semanticInputId: 'price', valueDecisionId: 'decision-1', valueDecisionRevision: 1 } };
function attempt(overrides: Partial<ActionAttempt> = {}): ActionAttempt { return { attemptId: 'attempt-1', actionId: 'action-1', taskId: 'task-1', sequence: 10, attemptedAt: '2026-07-27T10:00:00.000Z', targetIdentity: target, browserSessionId: 'session-1', browserGeneration: 2, transportStatus: 'issued', mayHaveChangedExternalState: true, ...overrides }; }
function observation(overrides: Partial<FreshBrowserObservation> = {}): FreshBrowserObservation { return { sequence: 11, observedAt: '2026-07-27T10:00:01.000Z', browserSessionId: 'session-1', browserGeneration: 2, observationId: 'obs-2', actualUrl: 'https://shop.example.test/products', ...overrides }; }
function subject(options: { observed?: FreshBrowserObservation; relocated?: typeof target; compare?: EphemeralVerificationComparator['compare']; registry?: boolean; throwObserve?: boolean; throwRelocate?: boolean } = {}) {
  const registry = new ExpectedEffectVerifierRegistry(); if (options.registry !== false) registry.register({ kind: 'field_value_equals' });
  const verifier = new BrowserVerifier({ registry, nextEvidenceId: () => 'evidence-1', observer: {
    observeFresh: async () => { if (options.throwObserve) throw new Error('offline'); return options.observed ?? observation(); },
    relocate: async () => { if (options.throwRelocate) throw new Error('lost'); return options.relocated ?? target; },
  } });
  const comparator: EphemeralVerificationComparator = { compare: options.compare ?? (() => ({ verdict: 'satisfied', reasonCode: 'effect_observed', actualDigest: 'actual' })) };
  return { verifier, comparator };
}

test('fresh agent-browser observations accept opaque token rotation but reject semantic drift', async () => {
  const rotated = { ...target, observationId: 'obs-2', targetToken: 'rotated-token' };
  const accepted = await subject({ relocated: rotated }).verifier.verify(attempt(), expectation, subject({ relocated: rotated }).comparator);
  assert.equal(accepted.outcome.status, 'success');
  const drifted = await subject({ relocated: { ...rotated, semanticFingerprint: 'textbox:other' } }).verifier.verify(attempt(), expectation, subject({ relocated: { ...rotated, semanticFingerprint: 'textbox:other' } }).comparator);
  assert.equal(drifted.outcome.status, 'unknown');
});

test('sensitive field evidence omits value-derived digest and retains no value', async () => {
  const probe = 'SYNTHETIC-SECRET-PROBE-9f7d2c';
  const { verifier, comparator } = subject({ compare: () => ({ verdict: 'satisfied', reasonCode: 'field_value_observed', actualEvidence: 'same', actualDigest: `sha256:${probe}` }) });
  const result = await verifier.verify(attempt(), expectation, comparator);
  const serialized = JSON.stringify(result.evidence);
  assert.equal('actualDigest' in result.evidence, false);
  assert.doesNotMatch(serialized, /SYNTHETIC-SECRET-PROBE|sha256/);
});
test('satisfied fresh same-target evidence is the only success path', async () => {
  const { verifier, comparator } = subject(); const result = await verifier.verify(attempt(), expectation, comparator);
  assert.deepEqual(result.outcome, { status: 'success', actionId: 'action-1', evidenceId: 'evidence-1' });
  assert.equal(result.evidence.kind, 'observed'); assert.equal(result.evidence.verdict, 'satisfied');
});

test('known mismatch becomes failure with observed evidence', async () => {
  const { verifier, comparator } = subject({ compare: () => ({ verdict: 'not_satisfied', reasonCode: 'value_mismatch' }) }); const result = await verifier.verify(attempt(), expectation, comparator);
  assert.deepEqual(result.outcome, { status: 'failure', actionId: 'action-1', reason: 'external_state_not_achieved', evidenceId: 'evidence-1' }); assert.equal(result.evidence.verdict, 'not_satisfied');
});

test('known failed and unknown transport never observe or retry', async () => {
  for (const transportStatus of ['known_failed', 'unknown'] as const) {
    const { verifier, comparator } = subject({ throwObserve: true }); const result = await verifier.verify(attempt({ transportStatus }), expectation, comparator);
    assert.equal(result.evidence.kind, 'transport'); assert.equal(result.outcome.status, transportStatus === 'known_failed' ? 'failure' : 'unknown');
  }
});

test('bare click and all observation ambiguity map to unknown', async () => {
  const cases = [
    subject(), subject({ observed: observation({ sequence: 10 }) }), subject({ observed: observation({ browserGeneration: 3 }) }),
    subject({ relocated: { ...target, nodeIdentity: 'other-node' } }), subject({ registry: false }), subject({ throwObserve: true }), subject({ throwRelocate: true }),
    subject({ compare: () => ({ verdict: 'indeterminate', reasonCode: 'value_hidden' }) }),
  ];
  const inputs = [undefined, expectation, expectation, expectation, expectation, expectation, expectation, expectation];
  for (let i = 0; i < cases.length; i++) { const result = await cases[i].verifier.verify(attempt(), inputs[i], cases[i].comparator); assert.equal(result.outcome.status, 'unknown'); assert.equal(result.evidence.verdict === 'indeterminate' || result.evidence.verdict === 'transport_unknown', true); }
});

test('unsupported effects and observation IDs cannot synthesize satisfaction', async () => {
  const unsupported: ExpectedEffect = { kind: 'object_status_equals', objectIdentity: 'order-1', status: 'paid' };
  const registry = new ExpectedEffectVerifierRegistry(); registry.register({ kind: 'object_status_equals' });
  const verifier = new BrowserVerifier({ registry, nextEvidenceId: () => 'evidence-1', observer: { observeFresh: async () => observation(), relocate: async () => target } });
  const result = await verifier.verify(attempt(), unsupported, { compare: (_effect, _target, observed) => ({ verdict: observed.objectStatuses?.['order-1'] === 'paid' ? 'satisfied' : 'indeterminate', reasonCode: 'object_status_unobservable' }) });
  assert.equal(result.outcome.status, 'unknown');
});

test('human intervention and invalid control state require distinct recovery', async () => {
  for (const [controlState, reason] of [['human_intervention', 'human_intervention'], ['invalid', 'control_state_invalid']] as const) {
    const { verifier, comparator } = subject({ observed: observation({ controlState }) }); const result = await verifier.verify(attempt(), expectation, comparator);
    assert.equal(result.outcome.status, 'recovery_required'); if (result.outcome.status === 'recovery_required') assert.equal(result.outcome.reason, reason);
  }
});
