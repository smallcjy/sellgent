import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AgentBrowserDriver } from './agentBrowserDriver.js';
import type { BrowserResult } from './browser.js';

const ctx = { sessionName: 'managed' };

describe('AgentBrowserDriver', () => {
  it('collects actual URL, title, and safe semantics from managed commands', async () => {
    const calls: string[] = [];
    const driver = new AgentBrowserDriver({ execute: async (command, args) => {
      calls.push(`${command}:${args.join(',')}`);
      if (command === 'snapshot') {
        return { success: true, data: { refs: { e1: { role: 'textbox', name: 'Email' }, e2: { role: 'button', name: 'Continue' } } } } satisfies BrowserResult;
      }
      if (command === 'tab') return { success: true, data: [{ url: 'https://example.com/account/profile', title: 'Account profile', active: true }] } satisfies BrowserResult;
      if (command === 'get') return { success: true, data: args[0] === 'url' ? 'https://example.com/account/profile' : 'Account profile' } satisfies BrowserResult;
      return { success: true, data: {} } satisfies BrowserResult;
    } });

    const page = await driver.observe(ctx);

    assert.equal(page.url, 'https://example.com/account/profile');
    assert.equal(page.origin, 'https://example.com');
    assert.equal(page.title, 'Account profile');
    assert.deepEqual(page.text, ['textbox', 'Email', 'button', 'Continue']);
    assert.deepEqual(calls, ['snapshot:', 'tab:', 'get:url', 'get:title']);
  });

  it('connects in the required named session', async () => {
    const calls: string[] = [];
    const driver = new AgentBrowserDriver({ execute: async (command) => {
      calls.push(command);
      if (command === 'snapshot') return { success: true, data: { origin: 'https://example.com', refs: { e1: { role: 'button', name: 'Submit' } } } } satisfies BrowserResult;
      return { success: true, data: {} } satisfies BrowserResult;
    } });
    await driver.connect('managed', { port: 1234, browserPath: '/devtools/browser/x' });
    const page = await driver.observe(ctx);
    assert.equal(page.url, 'https://example.com');
    assert.deepEqual(calls, ['connect', 'snapshot', 'tab', 'get', 'get']);
  });

  it('returns unknown when a state-changing command throws', async () => {
    const driver = new AgentBrowserDriver({ execute: async () => { throw new Error('connection lost'); } });
    const result = await driver.click('e1', ctx);
    assert.deepEqual(result, { status: 'unknown', error: 'connection lost' });
  });
});
