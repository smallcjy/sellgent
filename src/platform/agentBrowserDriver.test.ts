import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { AgentBrowserDriver } from './agentBrowserDriver.js';
import * as browserExecModule from './browserExec.js';
import type { BrowserResult } from './browser.js';

describe('AgentBrowserDriver', () => {
  describe('constructor', () => {
    it('should apply default options when not provided', () => {
      const driver = new AgentBrowserDriver({ sessionName: 'test-session' });
      assert.ok(driver);
    });

    it('should accept custom options', () => {
      const driver = new AgentBrowserDriver({
        sessionName: 'custom-session',
        timeout: 60000,
        headless: true,
        engine: 'firefox',
      });
      assert.ok(driver);
    });
  });

  describe('navigate', () => {
    it('should navigate to a URL successfully', async () => {
      const mockBrowserExec = mock.fn<typeof browserExecModule.browserExec>(
        async () =>
          ({
            success: true,
            data: { origin: 'https://example.com' },
          }) satisfies BrowserResult,
      );

      mock.method(browserExecModule, 'browserExec', mockBrowserExec);

      const driver = new AgentBrowserDriver({ sessionName: 'test-session' });
      await driver.navigate('https://example.com');

      assert.strictEqual(mockBrowserExec.mock.callCount(), 1);
      const call = mockBrowserExec.mock.calls[0];
      assert.strictEqual(call.arguments[0], 'open');
      assert.deepStrictEqual(call.arguments[1], ['https://example.com']);
    });

    it('should throw error when navigation fails', async () => {
      const mockBrowserExec = mock.fn<typeof browserExecModule.browserExec>(
        async () =>
          ({
            success: false,
            error: 'Network timeout',
          }) satisfies BrowserResult,
      );

      mock.method(browserExecModule, 'browserExec', mockBrowserExec);

      const driver = new AgentBrowserDriver({ sessionName: 'test-session' });
      await assert.rejects(
        async () => driver.navigate('https://example.com'),
        {
          message: /Failed to navigate.*Network timeout/,
        },
      );
    });
  });

  describe('snapshot', () => {
    it('should capture page snapshot successfully', async () => {
      const mockSnapshot = {
        origin: 'https://example.com',
        refs: {
          'ref-1': { role: 'button', name: 'Submit', value: undefined },
          'ref-2': { role: 'textbox', name: 'Email', value: '' },
        },
      };

      const mockBrowserExec = mock.fn<typeof browserExecModule.browserExec>(
        async () =>
          ({
            success: true,
            data: mockSnapshot,
          }) satisfies BrowserResult,
      );

      mock.method(browserExecModule, 'browserExec', mockBrowserExec);

      const driver = new AgentBrowserDriver({ sessionName: 'test-session' });
      const result = await driver.snapshot();

      assert.strictEqual(result.url, 'https://example.com');
      assert.strictEqual(result.origin, 'https://example.com');
      assert.deepStrictEqual(result.refs, mockSnapshot.refs);
      assert.strictEqual(result.title, undefined);
    });

    it('should handle snapshot failure', async () => {
      const mockBrowserExec = mock.fn<typeof browserExecModule.browserExec>(
        async () =>
          ({
            success: false,
            error: 'Browser not ready',
          }) satisfies BrowserResult,
      );

      mock.method(browserExecModule, 'browserExec', mockBrowserExec);

      const driver = new AgentBrowserDriver({ sessionName: 'test-session' });
      await assert.rejects(
        async () => driver.snapshot(),
        {
          message: /Failed to get page snapshot.*Browser not ready/,
        },
      );
    });
  });

  describe('find', () => {
    it('should find element by description with keyword matching', async () => {
      const mockSnapshot = {
        origin: 'https://example.com',
        refs: {
          'ref-1': { role: 'button', name: 'Submit Form', value: undefined },
          'ref-2': { role: 'textbox', name: 'Email Address', value: '' },
          'ref-3': { role: 'button', name: 'Cancel', value: undefined },
        },
      };

      const mockBrowserExec = mock.fn<typeof browserExecModule.browserExec>(
        async () =>
          ({
            success: true,
            data: mockSnapshot,
          }) satisfies BrowserResult,
      );

      mock.method(browserExecModule, 'browserExec', mockBrowserExec);

      const driver = new AgentBrowserDriver({ sessionName: 'test-session' });
      const result = await driver.find('submit button');

      assert.ok(result);
      assert.strictEqual(result.ref, 'ref-1');
      assert.strictEqual(result.role, 'button');
      assert.strictEqual(result.name, 'Submit Form');
    });

    it('should return null when no element matches', async () => {
      const mockSnapshot = {
        origin: 'https://example.com',
        refs: {
          'ref-1': { role: 'button', name: 'Submit', value: undefined },
        },
      };

      const mockBrowserExec = mock.fn<typeof browserExecModule.browserExec>(
        async () =>
          ({
            success: true,
            data: mockSnapshot,
          }) satisfies BrowserResult,
      );

      mock.method(browserExecModule, 'browserExec', mockBrowserExec);

      const driver = new AgentBrowserDriver({ sessionName: 'test-session' });
      const result = await driver.find('nonexistent element');

      assert.strictEqual(result, null);
    });

    it('should match all keywords in description', async () => {
      const mockSnapshot = {
        origin: 'https://example.com',
        refs: {
          'ref-1': { role: 'textbox', name: 'Email', value: '' },
          'ref-2': { role: 'textbox', name: 'Email Address', value: '' },
        },
      };

      const mockBrowserExec = mock.fn<typeof browserExecModule.browserExec>(
        async () =>
          ({
            success: true,
            data: mockSnapshot,
          }) satisfies BrowserResult,
      );

      mock.method(browserExecModule, 'browserExec', mockBrowserExec);

      const driver = new AgentBrowserDriver({ sessionName: 'test-session' });
      const result = await driver.find('email address textbox');

      assert.ok(result);
      assert.strictEqual(result.ref, 'ref-2');
    });
  });

  describe('click', () => {
    it('should click element successfully', async () => {
      const mockBrowserExec = mock.fn<typeof browserExecModule.browserExec>(
        async () =>
          ({
            success: true,
          }) satisfies BrowserResult,
      );

      mock.method(browserExecModule, 'browserExec', mockBrowserExec);

      const driver = new AgentBrowserDriver({ sessionName: 'test-session' });
      const elementRef = { ref: 'ref-1', role: 'button', name: 'Submit' };
      await driver.click(elementRef);

      assert.strictEqual(mockBrowserExec.mock.callCount(), 1);
      const call = mockBrowserExec.mock.calls[0];
      assert.strictEqual(call.arguments[0], 'click');
      assert.deepStrictEqual(call.arguments[1], ['ref-1']);
    });

    it('should throw error when click fails', async () => {
      const mockBrowserExec = mock.fn<typeof browserExecModule.browserExec>(
        async () =>
          ({
            success: false,
            error: 'Element not clickable',
          }) satisfies BrowserResult,
      );

      mock.method(browserExecModule, 'browserExec', mockBrowserExec);

      const driver = new AgentBrowserDriver({ sessionName: 'test-session' });
      const elementRef = { ref: 'ref-1', role: 'button', name: 'Submit' };
      await assert.rejects(
        async () => driver.click(elementRef),
        {
          message: /Failed to click element.*Element not clickable/,
        },
      );
    });
  });

  describe('fill', () => {
    it('should fill element with value successfully', async () => {
      const mockBrowserExec = mock.fn<typeof browserExecModule.browserExec>(
        async () =>
          ({
            success: true,
          }) satisfies BrowserResult,
      );

      mock.method(browserExecModule, 'browserExec', mockBrowserExec);

      const driver = new AgentBrowserDriver({ sessionName: 'test-session' });
      const elementRef = { ref: 'ref-2', role: 'textbox', name: 'Email' };
      await driver.fill(elementRef, 'test@example.com');

      assert.strictEqual(mockBrowserExec.mock.callCount(), 1);
      const call = mockBrowserExec.mock.calls[0];
      assert.strictEqual(call.arguments[0], 'fill');
      assert.deepStrictEqual(call.arguments[1], ['ref-2', 'test@example.com']);
    });

    it('should throw error when fill fails', async () => {
      const mockBrowserExec = mock.fn<typeof browserExecModule.browserExec>(
        async () =>
          ({
            success: false,
            error: 'Element is readonly',
          }) satisfies BrowserResult,
      );

      mock.method(browserExecModule, 'browserExec', mockBrowserExec);

      const driver = new AgentBrowserDriver({ sessionName: 'test-session' });
      const elementRef = { ref: 'ref-2', role: 'textbox', name: 'Email' };
      await assert.rejects(
        async () => driver.fill(elementRef, 'test@example.com'),
        {
          message: /Failed to fill element.*Element is readonly/,
        },
      );
    });
  });

  describe('eval', () => {
    it('should evaluate JavaScript successfully', async () => {
      const mockBrowserExec = mock.fn<typeof browserExecModule.browserExec>(
        async () =>
          ({
            success: true,
            data: { title: 'Example Page' },
          }) satisfies BrowserResult,
      );

      mock.method(browserExecModule, 'browserExec', mockBrowserExec);

      const driver = new AgentBrowserDriver({ sessionName: 'test-session' });
      const result = await driver.eval('return { title: document.title }');

      assert.deepStrictEqual(result, { title: 'Example Page' });
      assert.strictEqual(mockBrowserExec.mock.callCount(), 1);
      const call = mockBrowserExec.mock.calls[0];
      assert.strictEqual(call.arguments[0], 'eval');
    });

    it('should throw error when eval fails', async () => {
      const mockBrowserExec = mock.fn<typeof browserExecModule.browserExec>(
        async () =>
          ({
            success: false,
            error: 'Syntax error',
          }) satisfies BrowserResult,
      );

      mock.method(browserExecModule, 'browserExec', mockBrowserExec);

      const driver = new AgentBrowserDriver({ sessionName: 'test-session' });
      await assert.rejects(
        async () => driver.eval('invalid javascript'),
        {
          message: /Failed to evaluate JavaScript.*Syntax error/,
        },
      );
    });
  });

  describe('extract', () => {
    it('should extract data with text fields', async () => {
      const mockBrowserExec = mock.fn<typeof browserExecModule.browserExec>(
        async () =>
          ({
            success: true,
            data: { title: 'Example Page', description: 'A test page' },
          }) satisfies BrowserResult,
      );

      mock.method(browserExecModule, 'browserExec', mockBrowserExec);

      const driver = new AgentBrowserDriver({ sessionName: 'test-session' });
      const schema = {
        fields: [
          { name: 'title', type: 'text' as const, selector: 'h1' },
          { name: 'description', type: 'text' as const, selector: '.description' },
        ],
      };

      const result = await driver.extract(schema);

      assert.deepStrictEqual(result, {
        title: 'Example Page',
        description: 'A test page',
      });
    });

    it('should extract data with number fields', async () => {
      const mockBrowserExec = mock.fn<typeof browserExecModule.browserExec>(
        async () =>
          ({
            success: true,
            data: { price: 29.99 },
          }) satisfies BrowserResult,
      );

      mock.method(browserExecModule, 'browserExec', mockBrowserExec);

      const driver = new AgentBrowserDriver({ sessionName: 'test-session' });
      const schema = {
        fields: [{ name: 'price', type: 'number' as const, selector: '.price' }],
      };

      const result = await driver.extract(schema);

      assert.deepStrictEqual(result, { price: 29.99 });
    });

    it('should extract data with array fields', async () => {
      const mockBrowserExec = mock.fn<typeof browserExecModule.browserExec>(
        async () =>
          ({
            success: true,
            data: { items: ['Item 1', 'Item 2', 'Item 3'] },
          }) satisfies BrowserResult,
      );

      mock.method(browserExecModule, 'browserExec', mockBrowserExec);

      const driver = new AgentBrowserDriver({ sessionName: 'test-session' });
      const schema = {
        fields: [{ name: 'items', type: 'array' as const, selector: '.item' }],
      };

      const result = await driver.extract(schema);

      assert.deepStrictEqual(result, { items: ['Item 1', 'Item 2', 'Item 3'] });
    });

    it('should throw error when extraction fails', async () => {
      const mockBrowserExec = mock.fn<typeof browserExecModule.browserExec>(
        async () =>
          ({
            success: false,
            error: 'Selector not found',
          }) satisfies BrowserResult,
      );

      mock.method(browserExecModule, 'browserExec', mockBrowserExec);

      const driver = new AgentBrowserDriver({ sessionName: 'test-session' });
      const schema = {
        fields: [{ name: 'title', type: 'text' as const, selector: 'h1' }],
      };

      await assert.rejects(
        async () => driver.extract(schema),
        {
          message: /Failed to extract data.*Selector not found/,
        },
      );
    });
  });

  describe('close', () => {
    it('should close browser successfully', async () => {
      const mockBrowserExec = mock.fn<typeof browserExecModule.browserExec>(
        async () =>
          ({
            success: true,
          }) satisfies BrowserResult,
      );

      mock.method(browserExecModule, 'browserExec', mockBrowserExec);

      const driver = new AgentBrowserDriver({ sessionName: 'test-session' });
      await driver.close();

      assert.strictEqual(mockBrowserExec.mock.callCount(), 1);
      const call = mockBrowserExec.mock.calls[0];
      assert.strictEqual(call.arguments[0], 'close');
    });

    it('should throw error when close fails', async () => {
      const mockBrowserExec = mock.fn<typeof browserExecModule.browserExec>(
        async () =>
          ({
            success: false,
            error: 'Browser already closed',
          }) satisfies BrowserResult,
      );

      mock.method(browserExecModule, 'browserExec', mockBrowserExec);

      const driver = new AgentBrowserDriver({ sessionName: 'test-session' });
      await assert.rejects(
        async () => driver.close(),
        {
          message: /Failed to close browser.*Browser already closed/,
        },
      );
    });
  });
});
