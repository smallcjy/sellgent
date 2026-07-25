import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { assessBlocking, type PageObservation } from './blockingStateDetector.js';

function page(overrides: Partial<PageObservation> = {}): PageObservation {
  return { complete: true, url: 'https://shop.example.test/products', refs: { main: { role: 'button', name: 'Save changes' } }, ...overrides };
}

describe('assessBlocking', () => {
  it('blocks login pages and password forms', () => {
    assert.equal(assessBlocking(page({ url: 'https://shop.example.test/login' })).kind, 'blocked');
    assert.deepEqual(assessBlocking(page({ refs: { password: { role: 'textbox', name: 'Password' } } })), { kind: 'blocked', reason: 'login_required', evidence: [{ signal: 'password_input' }] });
  });

  it('blocks captcha signals', () => {
    assert.deepEqual(assessBlocking(page({ text: ['Complete the CAPTCHA challenge'] })), { kind: 'blocked', reason: 'captcha', evidence: [{ signal: 'captcha_signal' }] });
  });

  it('blocks OTP and known security checks', () => {
    assert.deepEqual(assessBlocking(page({ text: ['Enter your one-time passcode'] })), {
      kind: 'blocked', reason: 'two_factor', evidence: [{ signal: 'two_factor_signal' }],
    });
    assert.deepEqual(assessBlocking(page({ text: ['Verify your identity for this security check'] })), {
      kind: 'blocked', reason: 'security_check', evidence: [{ signal: 'security_check_signal' }],
    });
  });

  it('blocks an expired session', () => {
    assert.deepEqual(assessBlocking(page({ text: ['Your session has expired. Sign in again.'] })), { kind: 'blocked', reason: 'session_expired', evidence: [{ signal: 'session_expired_signal' }] });
  });

  it('treats an unknown challenge as uncertain', () => {
    assert.deepEqual(assessBlocking(page({ text: ['Challenge required before continuing'] })), { kind: 'uncertain', reason: 'unknown_security_page' });
  });

  it('fails closed for incomplete observations and missing trusted normal evidence', () => {
    assert.deepEqual(assessBlocking(page({ complete: false })), { kind: 'uncertain', reason: 'observation_failed' });
    assert.deepEqual(assessBlocking(page({ refs: {} })), { kind: 'uncertain', reason: 'unknown_security_page' });
  });

  it('lets an LLM report tighten a deterministically clear page', () => {
    assert.deepEqual(assessBlocking(page(), { requiresHuman: true, reason: 'two_factor' }), { kind: 'blocked', reason: 'two_factor', evidence: [] });
  });

  it('does not let an LLM clear report override a deterministic block', () => {
    assert.deepEqual(assessBlocking(page({ text: ['Complete the CAPTCHA challenge'] }), { requiresHuman: false }), { kind: 'blocked', reason: 'captcha', evidence: [{ signal: 'captcha_signal' }] });
  });
});
