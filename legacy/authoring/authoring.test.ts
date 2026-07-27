import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SensitiveInputGuard } from './sensitiveInputGuard.js';
import { AuthoringCandidateStore } from './candidateStore.js';

const definition = { name: 'submit-form', goal: 'Submit the form', page_hints: { url_pattern: 'https://example.test/*' }, constraints: {} };

test('SensitiveInputGuard rejects secrets without returning their value', () => {
  const raw = 'Authorization: Bearer actual-secret-value';
  const assessment = new SensitiveInputGuard().assess(raw);
  assert.equal(assessment.kind, 'rejected');
  if (assessment.kind === 'rejected') {
    assert.equal(assessment.reason, 'secret_or_authentication_material');
    assert.doesNotMatch(assessment.message, /actual-secret-value/);
  }
});

test('Candidate store applies revision CAS and one preview decision', () => {
  const store = new AuthoringCandidateStore();
  const candidate = store.create('authoring-1');
  const published = store.publishRevision(candidate.candidateId, 0, definition);
  assert.equal(published.ok, true);
  if (!published.ok) return;
  assert.equal(published.candidate.revision, 1);
  assert.equal(store.decidePreview(candidate.candidateId, 0, 'approve', 'decision-1').ok, false);
  const approved = store.decidePreview(candidate.candidateId, 1, 'approve', 'decision-1');
  assert.equal(approved.ok, true);
  assert.equal(store.decidePreview(candidate.candidateId, 1, 'approve', 'decision-2').ok, false);
  assert.equal(store.beginValidation(candidate.candidateId, 1).ok, true);
  assert.equal(store.markValidated(candidate.candidateId, 1, 'run-1').ok, true);
  assert.equal(store.cancel(candidate.candidateId, 1).ok, true);
  assert.equal(store.publishRevision(candidate.candidateId, 1, definition).ok, false);
});
