import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { browserExec } from './browserExec.js';

function childWith(result: unknown): ChildProcess {
  const child = new EventEmitter() as any;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  setImmediate(() => { child.stdout.emit('data', Buffer.from(JSON.stringify(result))); child.emit('close', 0); });
  return child;
}

test('browserExec fixes agent-browser version and requires a session', async () => {
  const calls: string[][] = [];
  await browserExec('open', ['https://example.com'], { sessionName: 'managed', spawnFn: (_cmd, args) => { calls.push(args); return childWith({ success: true }); } });
  assert.deepEqual(calls[0].slice(0, 6), ['-y', 'agent-browser@0.33.0', '--json', '--session', 'managed', 'open']);
  await assert.rejects(() => browserExec('open', [], { sessionName: '' }), /session is required/);
});

test('browserExec redacts endpoint, profile, secret assignments, fill values, and JSON-like browser fields', async () => {
  const child = new EventEmitter() as any;
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
  setImmediate(() => { child.stderr.emit('data', Buffer.from('ws://127.0.0.1:9222/devtools token=abc --user-data-dir=C:\\Temp\\sellgent-chrome-a fill e1 supersecret {"port":9222,"browserPath":"/devtools/browser/secret","ref":"e1","value":"supersecret"}')); child.emit('close', 1); });
  await assert.rejects(
    () => browserExec('fill', ['e1', 'supersecret'], { sessionName: 'managed', spawnFn: () => child }),
    (error: Error) => !error.message.includes('abc') && !error.message.includes('supersecret') && !error.message.includes('9222') && !error.message.includes('/devtools/browser/secret'),
  );
});

test('browserExec rejects abort before spawning', async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(() => browserExec('snapshot', [], { sessionName: 'managed', signal: controller.signal }), /aborted/);
});
