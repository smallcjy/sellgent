// agent-browser smoke tests (v0.6.0) — real CLI execution with environment gate
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { access, constants } from 'node:fs/promises';
import { browserExec } from './browserExec.js';
import type { BrowserSnapshot } from './browser.js';

/**
 * Environment gate: skip all tests if agent-browser not available.
 *
 * Run with: AGENT_BROWSER_AVAILABLE=1 npm run test:smoke
 * Without flag: tests skipped, CI passes
 */
const skipTests = !process.env.AGENT_BROWSER_AVAILABLE;

if (skipTests) {
  test.skip('agent-browser not available (set AGENT_BROWSER_AVAILABLE=1 to run smoke tests)');
}

const SESSION_NAME = 'smoke-test-session';

/**
 * C-01: Open a page successfully.
 *
 * Note: Using a simple page. First launch may be slow due to browser download/setup.
 */
test('C-01: Open AliExpress seller center', { timeout: 30000, skip: skipTests }, async () => {
  const result = await browserExec('open', ['https://sell.aliexpress.com'], {
    sessionName: SESSION_NAME,
  });

  assert.strictEqual(result.success, true, 'Browser should open successfully');
});

/**
 * C-02: Snapshot returns accessibility tree nodes.
 */
test('C-02: Snapshot returns nodes', { timeout: 15000, skip: skipTests }, async () => {
  const result = await browserExec('snapshot', ['--boxes'], {
    sessionName: SESSION_NAME,
  });

  assert.strictEqual(result.success, true, 'Snapshot command should succeed');
  assert.ok(result.data, 'Snapshot should return data');

  const snapshot = result.data as BrowserSnapshot;
  assert.ok(snapshot.origin, 'Snapshot should have origin');
  assert.ok(snapshot.refs, 'Snapshot should have refs map');
  assert.strictEqual(typeof snapshot.refs, 'object', 'refs should be an object');

  const refIds = Object.keys(snapshot.refs);
  assert.ok(refIds.length > 0, 'Snapshot should contain at least one ref');

  const firstRef = snapshot.refs[refIds[0]];
  assert.ok(firstRef.role, 'First node should have role');
});

/**
 * C-03: Close browser cleanly.
 */
test('C-03: Close browser', { timeout: 15000, skip: skipTests }, async () => {
  const result = await browserExec('close', [], {
    sessionName: SESSION_NAME,
  });

  assert.strictEqual(result.success, true, 'Browser should close successfully');
});
