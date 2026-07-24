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
 * C-01: Open AliExpress seller center (no login required for test).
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
  assert.ok(snapshot.url, 'Snapshot should have url');
  assert.ok(snapshot.title, 'Snapshot should have title');
  assert.ok(Array.isArray(snapshot.nodes), 'Snapshot should have nodes array');
  assert.ok(snapshot.nodes.length > 0, 'Snapshot should contain at least one node');

  const firstNode = snapshot.nodes[0];
  assert.ok(firstNode.ref, 'First node should have ref');
  assert.ok(firstNode.role, 'First node should have role');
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

/**
 * C-04: Session file persists after close (NF-3.1: path logged OK, content never logged).
 */
test('C-04: Session file persists', { timeout: 5000, skip: skipTests }, async () => {
  const sessionPath = '.claude/browser_session.json';

  // Should NOT throw (file exists)
  await assert.doesNotReject(
    async () => {
      await access(sessionPath, constants.F_OK);
    },
    'Session file should exist after browser close',
  );
});
