import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TargetReviewCoordinator } from './targetReviewCoordinator.js';
import type { BrowserDriver, BrowserTargetIdentity } from '../platform/browserDriver.js';

const target: BrowserTargetIdentity = { observationId: 'obs-1', documentGeneration: 'doc-1', nodeIdentity: 'node-1', targetToken: 'token-1', semanticFingerprint: 'button:save', pageDigest: 'page-1' };

function driver(events: string[], clear: 'cleared' | 'stale' = 'cleared'): BrowserDriver {
  return {
    connect: async () => {}, getConnectedEndpoint: async () => ({ port: 1, browserPath: 'x' }), observe: async () => ({ complete: true, url: 'https://example.test', refs: {} }),
    highlightTarget: async () => { events.push('highlight'); return { handle: 'h1' }; },
    clearHighlight: async () => { events.push('clear'); return clear; },
    open: async () => ({ status: 'executed' }), click: async () => ({ status: 'executed' }), fill: async () => ({ status: 'executed' }), disconnect: async () => {},
  };
}

function request(decide: () => Promise<import('./targetReviewCoordinator.js').TargetReviewDecision>) { return { actionId: 'action-1', sessionId: 'session-1', browserGeneration: 1, target, context: { sessionName: 'managed' }, decide }; }

async function approve(): Promise<import('./targetReviewCoordinator.js').TargetReviewDecision> { return 'approve'; }

test('target review clears the highlight before returning an approval grant', async () => {
  const events: string[] = [];
  const coordinator = new TargetReviewCoordinator(driver(events));
  const result = await coordinator.review(request(async () => { events.push('approve'); return 'approve'; }));
  assert.equal(result.status, 'approved');
  assert.deepEqual(events, ['highlight', 'approve', 'clear']);
});

test('target review rejection and clear failure fail closed', async () => {
  const rejected = new TargetReviewCoordinator(driver([]));
  assert.deepEqual(await rejected.review(request(async () => 'reject')), { status: 'rejected', reason: 'target_review_rejected' });
  const failedClear = new TargetReviewCoordinator(driver([], 'stale'));
  assert.deepEqual(await failedClear.review(request(approve)), { status: 'stale', reason: 'target_highlight_clear_failed' });
});

test('target review returns correction only after highlight cleanup', async () => {
  const events: string[] = [];
  const coordinator = new TargetReviewCoordinator(driver(events));
  const result = await coordinator.review(request(async () => { events.push('correct'); return { kind: 'correction', text: 'Use the billing email field.' }; }));
  assert.deepEqual(result, { status: 'corrected', correction: 'Use the billing email field.' });
  assert.deepEqual(events, ['highlight', 'correct', 'clear']);
});

test('target review emits a durable audit with its real review identifier', async () => {
  const entries: unknown[] = [];
  const coordinator = new TargetReviewCoordinator(driver([]), { append: async (entry: unknown) => { entries.push(entry); } } as any);
  const result = await coordinator.review(request(approve));
  assert.equal(result.status, 'approved');
  assert.equal(entries.length, 1);
  assert.equal((entries[0] as any).targetReviewId, result.status === 'approved' ? result.grant.targetReviewId : undefined);
});
test('target grants reject replay and any changed target identity', async () => {
  const coordinator = new TargetReviewCoordinator(driver([]));
  const reviewed = await coordinator.review(request(approve));
  assert.equal(reviewed.status, 'approved');
  if (reviewed.status !== 'approved') return;
  const base = { sessionId: 'session-1', browserGeneration: 1, ...target };
  assert.equal(coordinator.consumeIfExactMatch(reviewed.grant, base), true);
  assert.equal(coordinator.consumeIfExactMatch(reviewed.grant, base), false);
  const next = new TargetReviewCoordinator(driver([]));
  const other = await next.review(request(approve));
  assert.equal(other.status, 'approved');
  if (other.status !== 'approved') return;
  assert.equal(next.consumeIfExactMatch(other.grant, { ...base, nodeIdentity: 'node-2' }), false);
});
