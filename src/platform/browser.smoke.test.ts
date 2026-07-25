// Managed browser smoke test. Requires a locally installed visible Chrome and network access.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentBrowserDriver } from './agentBrowserDriver.js';
import { launchVisibleChrome, cleanupOwnedChrome } from '../browser/chromeLauncher.js';

const enabled = process.env.CHROME_SMOKE === '1';

test('managed visible Chrome connects and observes', { skip: !enabled, timeout: 45_000 }, async () => {
  const owned = await launchVisibleChrome();
  const driver = new AgentBrowserDriver();
  const sessionName = `smoke-${Date.now()}`;
  try {
    await driver.connect(sessionName, owned.endpoint);
    const page = await driver.observe({ sessionName });
    assert.equal(page.complete, true);
    await driver.disconnect({ sessionName });
  } finally {
    await cleanupOwnedChrome(owned);
  }
});
