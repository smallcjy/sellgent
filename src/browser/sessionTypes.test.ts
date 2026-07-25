import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { validateBrowserCommandPermit } from './sessionTypes.js';

describe('validateBrowserCommandPermit', () => {
  const context = { sessionId: 'session-1', generation: 3, state: 'AGENT_ACTIVE' as const };

  it('allows an agent action for the current session generation', () => {
    assert.deepEqual(validateBrowserCommandPermit({ sessionId: 'session-1', generation: 3, purpose: 'agent_action' }, context), { ok: true });
  });

  it('fails closed for a different session', () => {
    assert.deepEqual(validateBrowserCommandPermit({ sessionId: 'other', generation: 3, purpose: 'agent_action' }, context), { ok: false, reason: 'session_mismatch' });
  });

  it('fails closed for a stale generation', () => {
    assert.deepEqual(validateBrowserCommandPermit({ sessionId: 'session-1', generation: 2, purpose: 'agent_action' }, context), { ok: false, reason: 'stale_generation' });
  });

  it('allows only resume observation while resuming', () => {
    const resuming = { ...context, state: 'RESUMING' as const };
    assert.deepEqual(validateBrowserCommandPermit({ sessionId: 'session-1', generation: 3, purpose: 'agent_action' }, resuming), { ok: false, reason: 'state_disallowed' });
    assert.deepEqual(validateBrowserCommandPermit({ sessionId: 'session-1', generation: 3, purpose: 'resume_observation' }, resuming), { ok: true });
  });
});
