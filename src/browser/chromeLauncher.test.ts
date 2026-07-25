import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { waitForDevToolsActivePort, ChromeLaunchError, cleanupOwnedChrome, launchVisibleChrome } from './chromeLauncher.js';
import type { ChromeLauncherDependencies } from './chromeLauncher.js';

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

test('cleanupOwnedChrome removes the profile only after exit confirms graceful termination', async () => {
  const owned = child();
  let removed = false;
  owned.kill = (() => { (owned as { killed: boolean }).killed = true; return true; }) as ChildProcess['kill'];
  const cleanup = cleanupOwnedChrome({ instanceId: 'owned', process: owned, pid: 42, profileDir: 'profile', endpoint: { port: 9222, browserPath: '/devtools/browser/owned' } }, { cleanupTimeoutMs: 100 }, {
    remove: async () => { removed = true; },
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(removed, false);
  (owned as { exitCode: number | null }).exitCode = 0;
  owned.emit('exit', 0);
  await cleanup;
  assert.equal(removed, true);
});

test('cleanupOwnedChrome waits for exit after forced termination before removing the profile', async () => {
  const owned = child();
  const signals: Array<string | undefined> = [];
  let removed = false;
  owned.kill = ((signal?: NodeJS.Signals | number) => {
    signals.push(typeof signal === 'string' ? signal : undefined);
    (owned as { killed: boolean }).killed = true;
    return true;
  }) as ChildProcess['kill'];
  const cleanup = cleanupOwnedChrome({ instanceId: 'owned', process: owned, pid: 42, profileDir: 'profile', endpoint: { port: 9222, browserPath: '/devtools/browser/owned' } }, { cleanupTimeoutMs: 10 }, {
    remove: async () => { removed = true; },
  });

  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.deepEqual(signals, [undefined, 'SIGKILL']);
  assert.equal(removed, false);
  (owned as { exitCode: number | null }).exitCode = 1;
  owned.emit('exit', 1);
  await cleanup;
  assert.equal(removed, true);
});

test('startup cleanup waits for exit after a failed launch before removing its profile', async () => {
  const owned = child();
  let removed = false;
  owned.kill = (() => { (owned as { killed: boolean }).killed = true; return true; }) as ChildProcess['kill'];
  const launch = launchVisibleChrome({ cleanupTimeoutMs: 100 }, undefined, {
    locateChrome: async () => 'chrome',
    mkdtemp: (async () => 'profile') as unknown as ChromeLauncherDependencies['mkdtemp'],
    spawn: () => owned,
    readFile: async () => { throw new Error('not ready'); },
    remove: async () => { removed = true; },
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(removed, false);
  (owned as { exitCode: number | null }).exitCode = 1;
  owned.emit('exit', 1);
  await assert.rejects(launch, ChromeLaunchError);
  assert.equal(removed, true);
});
