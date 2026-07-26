import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { browserExec } from './browserExec.js';

function childWith(result: unknown): ChildProcess {
  const child = new EventEmitter() as any;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  setImmediate(() => { child.stdout.emit('data', Buffer.from(JSON.stringify(result))); child.emit('exit', 0, null); });
  return child;
}

test('browserExec fixes agent-browser version and requires a session', async () => {
  const calls: Array<{ command: string; args: string[]; shell: string | boolean | undefined }> = [];
  await browserExec('open', ['https://example.com'], { sessionName: 'managed', spawnFn: (command, args, options) => { calls.push({ command, args, shell: options?.shell }); return childWith({ success: true }); } });
  assert.equal(calls[0].command, 'npx');
  assert.equal(calls[0].shell, true);
  assert.equal(calls[0].args[0], '-y');
  assert.equal(calls[0].args[1], 'agent-browser@0.33.0');
  assert.equal(calls[0].args[5], 'open');
  await assert.rejects(() => browserExec('open', [], { sessionName: '' }), /session is required/);
});

test('browserExec redacts endpoint, profile, secret assignments, fill values, and JSON-like browser fields', async () => {
  const child = new EventEmitter() as any;
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
  setImmediate(() => { child.stderr.emit('data', Buffer.from('ws://127.0.0.1:9222/devtools token=abc --user-data-dir=C:\\Temp\\sellgent-chrome-a fill e1 supersecret {"port":9222,"browserPath":"/devtools/browser/secret","ref":"e1","value":"supersecret"}')); child.emit('exit', 1, null); });
  await assert.rejects(
    () => browserExec('fill', ['e1', 'supersecret'], { sessionName: 'managed', spawnFn: () => child }),
    (error: Error) => !error.message.includes('abc') && !error.message.includes('supersecret') && !error.message.includes('9222') && !error.message.includes('/devtools/browser/secret'),
  );
});

test('browserExec resolves on process exit even when inherited daemon pipes keep close pending', async () => {
  const child = new EventEmitter() as any;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  const result = browserExec('snapshot', [], { sessionName: 'managed', spawnFn: () => child });
  child.stdout.emit('data', Buffer.from('{"success":true,"data":{}}'));
  child.emit('exit', 0, null);
  assert.deepEqual(await result, { success: true, data: {} });
});

test('browserExec rejects abort before spawning', async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(() => browserExec('snapshot', [], { sessionName: 'managed', signal: controller.signal }), /aborted/);
});
