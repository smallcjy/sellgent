import { test } from 'node:test';
import assert from 'node:assert/strict';
import { locateChrome, ChromeNotFoundError } from './chromeLocator.js';

test('locateChrome prefers explicit configured path', async () => {
  const visited: string[] = [];
  const result = await locateChrome('C:\\Chrome\\chrome.exe', { exists: async (path) => { visited.push(path); return true; } });
  assert.equal(result, 'C:\\Chrome\\chrome.exe');
  assert.deepEqual(visited, ['C:\\Chrome\\chrome.exe']);
});

test('locateChrome fails closed when Chrome is unavailable', async () => {
  await assert.rejects(() => locateChrome(undefined, { platform: 'win32', exists: async () => false }), ChromeNotFoundError);
});
