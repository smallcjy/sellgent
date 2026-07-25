import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AgentBrowserDriver } from './agentBrowserDriver.js';
import type { BrowserResult } from './browser.js';

const ctx = { sessionName: 'managed' };

describe('AgentBrowserDriver', () => {
  it('connects and observes in the required named session', async () => {
    const calls: string[] = [];
    const driver = new AgentBrowserDriver({ execute: async (command) => {
      calls.push(command);
      if (command === 'snapshot') return { success: true, data: { origin: 'https://example.com', refs: { e1: { role: 'button', name: 'Submit' } } } } satisfies BrowserResult;
      return { success: true, data: {} } satisfies BrowserResult;
    } });
    await driver.connect('managed', { port: 1234, browserPath: '/devtools/browser/x' });
    const page = await driver.observe(ctx);
    assert.equal(page.url, 'https://example.com');
    assert.deepEqual(calls, ['connect', 'snapshot']);
  });

  it('returns unknown when a state-changing command throws', async () => {
    const driver = new AgentBrowserDriver({ execute: async () => { throw new Error('connection lost'); } });
    const result = await driver.click('e1', ctx);
    assert.deepEqual(result, { status: 'unknown', error: 'connection lost' });
  });
});
