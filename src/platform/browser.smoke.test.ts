// Windows real-browser smoke test. It deliberately covers BrowserSessionManager only;
// full CLI/LLM/Skill runtime smoke requires an external LLM and is nondeterministic.
import { createServer, type Server } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentBrowserDriver } from './agentBrowserDriver.js';
import type { PageObservation } from './browserDriver.js';
import { BrowserSessionManager } from '../browser/browserSessionManager.js';
import {
  cleanupOwnedChrome,
  launchVisibleChrome,
  type OwnedChrome,
} from '../browser/chromeLauncher.js';

const enabled = process.env.CHROME_SMOKE === '1';
const fixturePath = join(process.cwd(), 'test', 'fixtures', 'browser-smoke', 'form.html');

test('BrowserSessionManager starts an owned Chrome, drives a visible local fixture, and preserves an external Chrome', { skip: !enabled, timeout: 90_000 }, async () => {
  const server = await startFixtureServer();
  const fixtureUrl = `http://127.0.0.1:${server.port}/form.html`;
  const external = await launchVisibleChrome();
  const externalDriver = new AgentBrowserDriver();
  const externalSession = `external-smoke-${Date.now()}`;
  let managed: OwnedChrome | undefined;
  let manager: BrowserSessionManager | undefined;

  try {
    await externalDriver.connect(externalSession, external.endpoint);
    await externalDriver.open(fixtureUrl, { sessionName: externalSession });
    assert.equal((await externalDriver.observe({ sessionName: externalSession })).complete, true);

    manager = new BrowserSessionManager({
      driver: new AgentBrowserDriver(),
      dependencies: {
        launcher: async (config, signal) => {
          managed = await launchVisibleChrome(config, signal);
          return managed;
        },
        cleanup: cleanupOwnedChrome,
      },
    });

    // Startup covers launcher, explicit connect, endpoint identity, and ready observation.
    await manager.ensureReady();
    assert.equal(manager.getState(), 'READY');
    assert.ok(managed?.pid);

    manager.activateAgent();
    const permit = manager.issueAgentActionPermit();
    assert.equal((await manager.run({ kind: 'open', url: fixtureUrl }, permit)).status, 'executed');

    const beforeFill = await manager.observe(permit);
    const field = findRef(beforeFill, 'textbox', 'Display name');
    assert.equal((await manager.run({ kind: 'fill', ref: field, value: 'Smoke User' }, permit)).status, 'executed');

    const beforeClick = await manager.observe(permit);
    const submit = findRef(beforeClick, 'button', 'Save changes');
    assert.equal((await manager.run({ kind: 'click', ref: submit }, permit)).status, 'executed');

    const afterClick = await manager.observe(permit);
    assert.match(pageText(afterClick), /Saved:\s*Smoke User/i);

    const managedPid = managed.pid;
    const managedProfile = managed.profileDir;
    await manager.close();
    assert.equal(manager.getState(), 'CLOSED');
    await assert.rejects(() => stat(managedProfile));

    // The separately launched Chrome has a distinct profile/PID and stays usable after managed close.
    assert.notEqual(external.pid, managedPid);
    assert.equal(external.process.exitCode, null);
    assert.equal(external.process.killed, false);
    assert.equal((await externalDriver.observe({ sessionName: externalSession })).complete, true);
  } finally {
    await manager?.close();
    try { await externalDriver.disconnect({ sessionName: externalSession }); } catch { /* Cleanup is best effort. */ }
    await cleanupOwnedChrome(external);
    await server.close();
  }
});

function findRef(page: PageObservation, role: string, name: string): string {
  const found = Object.entries(page.refs).find(([, node]) => node.role === role && node.name === name);
  assert.ok(found, `Expected ${role} named ${name} in the visible fixture`);
  return found[0];
}

function pageText(page: PageObservation): string {
  return [
    ...(page.text ?? []),
    ...Object.values(page.refs).flatMap((node) => [node.name, node.value]),
  ].filter((value): value is string => typeof value === 'string').join('\n');
}

async function startFixtureServer(): Promise<{ port: number; close(): Promise<void> }> {
  const html = await readFile(fixturePath);
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(html);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fixture server did not bind to a local port');
  return { port: address.port, close: () => closeServer(server) };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
