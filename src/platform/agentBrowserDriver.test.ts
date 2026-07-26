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

  it('connects to the owned browser port in the required named session', async () => {
    const calls: string[] = [];
    const driver = new AgentBrowserDriver({ execute: async (command, args, options) => {
      calls.push(`${(options.globalArgs ?? []).join(',')}|${command}:${args.join(',')}`);
      if (command === 'snapshot') return { success: true, data: { origin: 'https://example.com', refs: { e1: { role: 'button', name: 'Submit' } } } } satisfies BrowserResult;
      return { success: true, data: {} } satisfies BrowserResult;
    } });
    await driver.connect('managed', { port: 1234, browserPath: '/devtools/browser/x' });
    const page = await driver.observe(ctx);
    assert.equal(page.url, 'https://example.com');
    assert.deepEqual(calls, [
      '--cdp,1234|snapshot:',
      '--cdp,1234|snapshot:',
      '--cdp,1234|tab:',
      '--cdp,1234|get:url',
      '--cdp,1234|get:title',
    ]);
  });

  it('keeps the owned CDP port on every managed command', async () => {
    const calls: string[] = [];
    const driver = new AgentBrowserDriver({ execute: async (command, args, options) => {
      calls.push(`${(options.globalArgs ?? []).join(',')}|${command}:${args.join(',')}`);
      return { success: true, data: command === 'snapshot' ? { origin: 'about:blank', refs: {} } : {} } satisfies BrowserResult;
    } });

    await driver.connect('managed', { port: 45678, browserPath: '/devtools/browser/owned' });
    assert.deepEqual(await driver.getConnectedEndpoint('managed'), {
      port: 45678,
      browserPath: '/devtools/browser/connected',
    });
    await driver.open('https://example.com', ctx);
    assert.deepEqual(calls, [
      '--cdp,45678|snapshot:',
      '--cdp,45678|snapshot:',
      '--cdp,45678|open:https://example.com',
    ]);
  });

  it('rejects endpoint identity before a managed connection exists', async () => {
    const driver = new AgentBrowserDriver({ execute: async () => ({ success: true, data: {} }) });
    await assert.rejects(() => driver.getConnectedEndpoint('managed'), /identity was unavailable/);
  });

  it('normalizes refs from the real agent-browser snapshot data shape', async () => {
    const driver = new AgentBrowserDriver({ execute: async (command) => {
      if (command === 'snapshot') return {
        success: true,
        data: {
          origin: 'https://example.com/form',
          refs: {
            e1: { role: 'textbox', name: 'Display name' },
            e2: { role: 'button', name: 'Save changes' },
            invalid: { name: 'Missing role' },
          },
          snapshot: '- textbox "Display name" [ref=e1]\n- paragraph\n  - StaticText Saved: Smoke User',
        },
      } satisfies BrowserResult;
      if (command === 'get') return { success: true, data: 'https://example.com/form' } satisfies BrowserResult;
      return { success: true, data: {} } satisfies BrowserResult;
    } });

    const page = await driver.observe(ctx);
    assert.deepEqual(page.refs, {
      e1: { role: 'textbox', name: 'Display name' },
      e2: { role: 'button', name: 'Save changes' },
    });
    assert.ok(page.text?.includes('Saved: Smoke User'));
  });

  it('returns unknown when a state-changing command throws', async () => {
    const driver = new AgentBrowserDriver({ execute: async () => { throw new Error('connection lost'); } });
    const result = await driver.click('e1', ctx);
    assert.deepEqual(result, { status: 'unknown', error: 'connection lost' });
  });
});
