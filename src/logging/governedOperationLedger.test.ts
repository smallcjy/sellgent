import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { GovernedOperationLedger, OperationLog } from './operationLog.js';

function input() {
  return {
    intentId: 'intent-1', actionId: 'action-1', taskId: 'task-1', bindingDigest: 'binding', reasonCode: 'authorized', safeSummary: 'Approved update',
    lineage: { taskId: 'task-1', semanticInputIds: ['price'], sourceRevisionIds: ['source@1'], artifactRefs: [{ artifactId: 'source', revision: 1 }, { artifactId: 'decision', revision: 1 }], valueDecisionRefs: [{ artifactId: 'decision', revision: 1 }], sourceRefreshId: 'refresh', targetReviewId: 'review', gateDecisionId: 'gate', writeAuthorizationId: 'authorization' },
  };
}
async function tempLedger() {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-'));
  return { dir, ledger: new GovernedOperationLedger(new OperationLog(join(dir, 'ops.jsonl'))) };
}

test('intent append failure is a pre-side-effect barrier', async () => {
  let writes = 0;
  const log = { append: async () => { throw new Error('disk unavailable'); } } as unknown as OperationLog;
  const ledger = new GovernedOperationLedger(log);
  const result = await ledger.appendActionIntent(input());
  if (result.ok) writes++;
  assert.deepEqual(result, { ok: false, reasonCode: 'intent_append_failed' });
  assert.equal(writes, 0);
});

test('staged append failpoints never report success after a possible effect', async () => {
  for (const failAt of [1, 2, 3]) {
    let calls = 0;
    const log = { append: async () => { calls++; if (calls === failAt + 1) throw new Error('append failed'); } } as unknown as OperationLog;
    const ledger = new GovernedOperationLedger(log);
    const appended = await ledger.appendActionIntent(input());
    assert.equal(appended.ok, true);
    if (!appended.ok) continue;
    const staged = ledger.stageComplete(appended.intent,
      { recordType: 'action_attempt', attemptId: 'attempt', intentId: 'intent-1', actionId: 'action-1', taskId: 'task-1', transportStatus: 'issued', mayHaveChangedExternalState: true, reasonCode: 'issued' },
      { recordType: 'verification_evidence', evidenceId: 'evidence', intentId: 'intent-1', attemptId: 'attempt', actionId: 'action-1', taskId: 'task-1', verdict: 'satisfied', reasonCode: 'observed' },
      { status: 'success', actionId: 'action-1', evidenceId: 'evidence' });
    const result = await ledger.appendStaged(staged);
    assert.equal(result.ok, false);
    assert.equal(result.outcome.status, 'unknown');
    assert.equal(ledger.incompleteIntentIds().includes('intent-1'), true);
  }
});

test('terminal append failure with no possible side effect requires recovery', async () => {
  let calls = 0;
  const log = { append: async () => { calls++; if (calls === 4) throw new Error('terminal append failed'); } } as unknown as OperationLog;
  const ledger = new GovernedOperationLedger(log);
  const appended = await ledger.appendActionIntent(input());
  assert.equal(appended.ok, true); if (!appended.ok) return;
  const staged = ledger.stageComplete(appended.intent,
    { recordType: 'action_attempt', attemptId: 'attempt', intentId: 'intent-1', actionId: 'action-1', taskId: 'task-1', transportStatus: 'known_failed', mayHaveChangedExternalState: false, reasonCode: 'not_issued' },
    { recordType: 'verification_evidence', evidenceId: 'evidence', intentId: 'intent-1', attemptId: 'attempt', actionId: 'action-1', taskId: 'task-1', verdict: 'known_failed', reasonCode: 'not_issued' },
    { status: 'failure', actionId: 'action-1', evidenceId: 'evidence', reasonCode: 'pre_attempt_failure' });
  const result = await ledger.appendStaged(staged);
  assert.equal(result.outcome.status, 'recovery_required');
  assert.equal(result.outcome.reasonCode, 'control_state_invalid');
});
