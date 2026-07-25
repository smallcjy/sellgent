import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { waitForDevToolsActivePort, ChromeLaunchError } from './chromeLauncher.js';

function child(): ChildProcess {
  const result = new EventEmitter() as ChildProcess;
  Object.assign(result, { pid: 42, exitCode: null, killed: false });
  return result;
}

test('waitForDevToolsActivePort accepts only a valid profile endpoint', async () => {
  const endpoint = await waitForDevToolsActivePort('profile', child(), 100, undefined, {
    readFile: async () => '45678\n/devtools/browser/owned\n',
  });
  assert.deepEqual(endpoint, { port: 45678, browserPath: '/devtools/browser/owned' });
});

test('waitForDevToolsActivePort fails when owned Chrome exits', async () => {
  const owned = child();
  const promise = waitForDevToolsActivePort('profile', owned, 1000, undefined, { readFile: async () => { throw new Error('not ready'); } });
  owned.emit('exit', 1);
  await assert.rejects(promise, ChromeLaunchError);
});
