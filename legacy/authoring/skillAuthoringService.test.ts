import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SkillDefinition, SkillResult } from '../skill/types.js';
import { SkillAuthoringService } from './skillAuthoringService.js';
import type { SkillCandidateGenerator } from './candidateGenerator.js';
import { SensitiveInputGuard } from './sensitiveInputGuard.js';
import { OperationLog } from '../logging/operationLog.js';
import { join } from 'node:path';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';

const definition: SkillDefinition = {
  name: 'submit-form', goal: 'Submit the form', page_hints: { url_pattern: 'https://example.test/*' }, constraints: {},
};

function setup(raw: unknown = definition, validation: SkillResult = { success: true, reason: 'goal_achieved', rounds: 1, history: [] }) {
  let generated = 0;
  let saved = 0;
  const generator: SkillCandidateGenerator = { async generate() { generated++; return raw; } };
  const service = new SkillAuthoringService({
    generator,
    validateDefinition: async () => validation,
    repository: { async inspect() { return undefined; }, async save(value: SkillDefinition) { saved++; return { name: value.name, contentHash: 'a'.repeat(64) }; } },
  });
  return { service, counts: () => ({ generated, saved }) };
}

test('generator clarification asks without publishing or validating a candidate', async () => {
  let validations = 0;
  const service = new SkillAuthoringService({
    generator: { async generate() { return { kind: 'needs_clarification', question: 'Which visible page should this Skill operate on?' }; } },
    validateDefinition: async () => { validations++; return { success: true, reason: 'goal_achieved', rounds: 1, history: [] }; },
    repository: { async inspect() { return undefined; }, async save(value: SkillDefinition) { return { name: value.name, contentHash: 'a'.repeat(64) }; } },
  });
  const outcome = await service.start('clarifying-authoring', { goal: 'Help me create a Skill.' });
  assert.deepEqual(outcome, { status: 'clarifying', message: 'Which visible page should this Skill operate on?' });
  assert.equal(validations, 0);
});

test('clarification answer resumes the same candidate with only admitted semantic context', async () => {
  const calls: Array<{ goal: string; pageContext?: string; correction?: string }> = [];
  const service = new SkillAuthoringService({
    generator: { async generate(input) {
      calls.push(input);
      return calls.length === 1 ? { kind: 'needs_clarification', question: 'Which visible page should this Skill operate on?' } : definition;
    } },
    validateDefinition: async () => ({ success: true, reason: 'goal_achieved', rounds: 1, history: [] }),
    repository: { async inspect() { return undefined; }, async save(value: SkillDefinition) { return { name: value.name, contentHash: 'a'.repeat(64) }; } },
  });
  const clarifying = await service.start('continuous-authoring', { goal: 'Help me create a Skill.' });
  assert.equal(clarifying.status, 'clarifying');
  const candidate = service.store.getByAuthoringId('continuous-authoring');
  assert.ok(candidate);
  const resumed = await service.clarify('continuous-authoring', 'The visible checkout form.');
  assert.equal(resumed.status, 'candidate_ready');
  if (resumed.status === 'candidate_ready') assert.equal(resumed.candidate.candidateId, candidate?.candidateId);
  assert.deepEqual(calls[1], { goal: 'Help me create a Skill.', correction: 'The visible checkout form.' });
  assert.equal(service.store.getByAuthoringId('continuous-authoring')?.candidateId, candidate?.candidateId);
});

test('cancelling an active validation prevents a delayed result from becoming saveable', async () => {
  let release!: () => void;
  const service = new SkillAuthoringService({
    generator: { async generate() { return definition; } },
    validateDefinition: async () => await new Promise<SkillResult>(resolve => { release = () => resolve({ success: true, reason: 'goal_achieved', rounds: 1, history: [] }); }),
    repository: { async inspect() { return undefined; }, async save(value: SkillDefinition) { return { name: value.name, contentHash: 'a'.repeat(64) }; } },
  });
  const ready = await service.start('cancel-validation', { goal: 'Submit a visible form.' });
  if (ready.status !== 'candidate_ready') return;
  await service.decidePreview(ready.candidate.candidateId, ready.candidate.revision, 'approve');
  const validating = service.validate(ready.candidate.candidateId, ready.candidate.revision);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(service.cancel(ready.candidate.candidateId, ready.candidate.revision), { status: 'not_saved', reason: 'cancelled' });
  release();
  assert.deepEqual(await validating, { status: 'not_saved', reason: 'cancelled' });
});

test('authoring generates, previews, validates, and persists only after separate approvals', async () => {
  const { service, counts } = setup();
  const ready = await service.start('authoring-1', { goal: 'Submit a visible form.' });
  assert.equal(ready.status, 'candidate_ready');
  if (ready.status !== 'candidate_ready') return;
  assert.equal(counts().saved, 0);
  assert.equal((await service.decidePreview(ready.candidate.candidateId, 1, 'approve')).status, 'validating');
  const validated = await service.validate(ready.candidate.candidateId, 1);
  assert.equal(validated.status, 'awaiting_save_approval');
  assert.equal(counts().saved, 0);
  const saved = await service.decideSave(ready.candidate.candidateId, 1, 'approve');
  assert.deepEqual(saved, { status: 'saved', name: 'submit-form' });
  assert.equal(counts().saved, 1);
});

test('authoring audit records a replayable safe chain without secrets', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'authoring-audit-'));
  const log = new OperationLog(join(dir, 'operations.jsonl'));
  const service = new SkillAuthoringService({
    generator: { async generate() { return definition; } },
    validateDefinition: async () => ({ success: true, reason: 'goal_achieved', rounds: 1, history: [] }),
    repository: { async inspect() { return undefined; }, async save(value: SkillDefinition) { return { name: value.name, contentHash: 'a'.repeat(64) }; } },
    log,
  });
  const goal = 'Submit the customer form with token=not-recorded-secret.';
  const ready = await service.start('audit-1', { goal });
  assert.equal(ready.status, 'candidate_ready');
  if (ready.status !== 'candidate_ready') return;
  await service.decidePreview(ready.candidate.candidateId, 1, 'approve');
  await service.validate(ready.candidate.candidateId, 1);
  await service.decideSave(ready.candidate.candidateId, 1, 'approve');
  const records = await log.load();
  const events = records.filter((record) => record.recordType === 'skill_authoring');
  assert.deepEqual(events.map((record) => record.event), ['started', 'goal_summary_recorded', 'preview_presented', 'preview_approved', 'validation_started', 'validation_succeeded', 'save_approved', 'persisted']);
  const validation = events.find((record) => record.event === 'validation_succeeded');
  const saved = events.find((record) => record.event === 'persisted');
  assert.ok(validation?.validationRunId);
  assert.equal(saved?.validationRunId, validation?.validationRunId);
  assert.ok(saved?.saveDecisionId);
  assert.doesNotMatch(JSON.stringify(records), /not-recorded-secret/);
  await rm(dir, { recursive: true, force: true });
});

test('authoring fails closed when required audit append fails before generation', async () => {
  let generated = 0;
  const service = new SkillAuthoringService({
    generator: { async generate() { generated++; return definition; } },
    validateDefinition: async () => ({ success: true, reason: 'goal_achieved', rounds: 1, history: [] }),
    repository: { async inspect() { return undefined; }, async save(value: SkillDefinition) { return { name: value.name, contentHash: 'a'.repeat(64) }; } },
    log: { async append() { throw new Error('disk unavailable'); } },
  });
  assert.deepEqual(await service.start('audit-failure', { goal: 'Submit the form.' }), { status: 'failed', phase: 'generation', reason: 'audit_append_failed' });
  assert.equal(generated, 0);
});

test('invalid generation never reaches validation or persistence', async () => {
  const { service, counts } = setup({ ...definition, steps: ['click submit'] });
  const outcome = await service.start('authoring-2', { goal: 'Submit a visible form.' });
  assert.equal(outcome.status, 'failed');
  assert.equal(counts().saved, 0);
});

test('validation failure requires a corrected revision before a new validation can succeed', async () => {
  let validationCalls = 0;
  const generator: SkillCandidateGenerator = { async generate() { return definition; } };
  const service = new SkillAuthoringService({
    generator,
    validateDefinition: async () => validationCalls++ === 0
      ? { success: false, reason: 'target_not_achieved', rounds: 1, history: [] }
      : { success: true, reason: 'goal_achieved', rounds: 1, history: [] },
    repository: { async inspect() { return undefined; }, async save(value: SkillDefinition) { return { name: value.name, contentHash: 'a'.repeat(64) }; } },
  });
  const ready = await service.start('authoring-correction', { goal: 'Submit a visible form.' });
  if (ready.status !== 'candidate_ready') return;
  await service.decidePreview(ready.candidate.candidateId, 1, 'approve');
  assert.deepEqual(await service.validate(ready.candidate.candidateId, 1), { status: 'not_saved', reason: 'validation_failed' });
  const revised = await service.revise(ready.candidate.candidateId, 1, 'Use the visible submit control.');
  assert.equal(revised.status, 'candidate_ready');
  if (revised.status !== 'candidate_ready') return;
  await service.decidePreview(revised.candidate.candidateId, 2, 'approve');
  assert.equal((await service.validate(revised.candidate.candidateId, 2)).status, 'awaiting_save_approval');
});

test('validation propagates a target correction to the revised preview without making the old revision saveable', async () => {
  let service!: SkillAuthoringService;
  service = new SkillAuthoringService({
    generator: { async generate() { return definition; } },
    validateDefinition: async (_definition, _signal, context) => {
      const revised = await service.revise(context!.candidateId, context!.revision, 'Use the final submit control.');
      if (revised.status !== 'candidate_ready') throw new Error('revision failed');
      return { success: false, reason: 'target_not_achieved', rounds: 1, history: [], authoring: { status: 'candidate_ready', candidateId: revised.candidate.candidateId, revision: revised.candidate.revision, preview: revised.preview } };
    },
    repository: { async inspect() { return undefined; }, async save(value: SkillDefinition) { return { name: value.name, contentHash: 'a'.repeat(64) }; } },
  });
  const ready = await service.start('correction-lifecycle', { goal: 'Submit the visible form.' });
  if (ready.status !== 'candidate_ready') return;
  await service.decidePreview(ready.candidate.candidateId, ready.candidate.revision, 'approve');
  const corrected = await service.validate(ready.candidate.candidateId, ready.candidate.revision);
  assert.equal(corrected.status, 'candidate_ready');
  if (corrected.status === 'candidate_ready') {
    assert.equal(corrected.candidate.candidateId, ready.candidate.candidateId);
    assert.equal(corrected.candidate.revision, ready.candidate.revision + 1);
    assert.match(corrected.preview, /Name: submit-form/);
  }
  assert.equal((await service.decideSave(ready.candidate.candidateId, ready.candidate.revision, 'approve')).status, 'failed');
});

test('preview rejection and cancellation prevent validation and persistence', async () => {
  const rejected = setup();
  const ready = await rejected.service.start('authoring-3', { goal: 'Submit a visible form.' });
  assert.equal(ready.status, 'candidate_ready');
  if (ready.status !== 'candidate_ready') return;
  assert.deepEqual(await rejected.service.decidePreview(ready.candidate.candidateId, 1, 'reject'), { status: 'not_saved', reason: 'rejected' });
  assert.equal(rejected.counts().saved, 0);

  const cancelled = setup();
  const second = await cancelled.service.start('authoring-4', { goal: 'Submit a visible form.' });
  if (second.status !== 'candidate_ready') return;
  assert.deepEqual(await cancelled.service.decidePreview(second.candidate.candidateId, 1, 'cancel'), { status: 'not_saved', reason: 'cancelled' });
  assert.equal(cancelled.counts().saved, 0);
});

test('secret input is blocked before generation and error does not disclose it', async () => {
  const { service, counts } = setup();
  const secret = 'Authorization: Bearer this-is-a-secret-value';
  const result = await service.start('authoring-5', { goal: secret });
  assert.equal(result.status, 'failed');
  assert.equal(counts().generated, 0);
  assert.equal(counts().saved, 0);
  assert.doesNotMatch(JSON.stringify(result), /this-is-a-secret-value/);
});

test('save rejection prevents repository persistence', async () => {
  const { service, counts } = setup();
  const ready = await service.start('authoring-6', { goal: 'Submit a visible form.' });
  if (ready.status !== 'candidate_ready') return;
  await service.decidePreview(ready.candidate.candidateId, 1, 'approve');
  await service.validate(ready.candidate.candidateId, 1);
  assert.deepEqual(await service.decideSave(ready.candidate.candidateId, 1, 'reject'), { status: 'not_saved', reason: 'rejected' });
  assert.equal(counts().saved, 0);
});

test('save conflict requires explicit CAS-safe replace or rename', async () => {
  let saved = 0;
  let currentHash = 'a'.repeat(64);
  const service = new SkillAuthoringService({
    generator: { async generate() { return definition; } },
    validateDefinition: async () => ({ success: true, reason: 'goal_achieved', rounds: 1, history: [] }),
    repository: {
      async inspect() { return { name: definition.name, contentHash: currentHash }; },
      async save(_definition: SkillDefinition, options?: { expectedContentHash?: string }) {
        if (options?.expectedContentHash !== currentHash) throw new Error('Skill name conflict');
        saved++;
        return { name: definition.name, contentHash: 'b'.repeat(64) };
      },
    },
  });
  const ready = await service.start('authoring-conflict', { goal: 'Submit a visible form.' });
  if (ready.status !== 'candidate_ready') return;
  await service.decidePreview(ready.candidate.candidateId, 1, 'approve');
  await service.validate(ready.candidate.candidateId, 1);
  const conflict = await service.decideSave(ready.candidate.candidateId, 1, 'approve');
  assert.equal(conflict.status, 'save_conflict');
  assert.equal(saved, 0);
  currentHash = 'c'.repeat(64);
  const replaced = await service.resolveSaveConflict(ready.candidate.candidateId, 1, 'replace');
  assert.equal(replaced.status, 'saved');
  assert.equal(saved, 1);

  const second = await service.start('authoring-rename-conflict', { goal: 'Submit a visible form.' });
  if (second.status !== 'candidate_ready') return;
  await service.decidePreview(second.candidate.candidateId, 1, 'approve');
  await service.validate(second.candidate.candidateId, 1);
  const secondConflict = await service.decideSave(second.candidate.candidateId, 1, 'approve');
  assert.equal(secondConflict.status, 'save_conflict');
  const renamed = await service.resolveSaveConflict(second.candidate.candidateId, 1, 'rename', 'submit-form-copy');
  assert.equal(renamed.status, 'candidate_ready');
  if (renamed.status === 'candidate_ready') {
    assert.equal(renamed.candidate.revision, 2);
    assert.equal(renamed.candidate.definition?.name, 'submit-form-copy');
  }
  assert.equal(saved, 1);
});

test('late save conflict after approval does not persist or silently replace', async () => {
  let saveCalls = 0;
  const service = new SkillAuthoringService({
    generator: { async generate() { return definition; } },
    validateDefinition: async () => ({ success: true, reason: 'goal_achieved', rounds: 1, history: [] }),
    repository: {
      async inspect() { return undefined; },
      async save() { saveCalls++; throw new Error('Skill name conflict'); },
    },
  });
  const ready = await service.start('authoring-race', { goal: 'Submit a visible form.' });
  if (ready.status !== 'candidate_ready') return;
  await service.decidePreview(ready.candidate.candidateId, 1, 'approve');
  await service.validate(ready.candidate.candidateId, 1);
  const result = await service.decideSave(ready.candidate.candidateId, 1, 'approve');
  assert.equal(result.status, 'failed');
  assert.equal(saveCalls, 1);
});

test('SensitiveInputGuard messages never echo rejected values', () => {
  const value = 'password=very-secret-value';
  const result = new SensitiveInputGuard().assess(value);
  assert.equal(result.kind, 'rejected');
  if (result.kind === 'rejected') assert.doesNotMatch(result.message, /very-secret-value/);
});
