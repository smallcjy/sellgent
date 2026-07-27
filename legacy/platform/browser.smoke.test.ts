// Windows real-browser smoke test. It deliberately remains opt-in because it needs a visible Chrome desktop.
import { createServer, type Server } from 'node:http';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentBrowserDriver } from './agentBrowserDriver.js';
import type { PageObservation } from './browserDriver.js';
import { BrowserSessionManager } from '../browser/browserSessionManager.js';
import { BrowserControlCoordinator } from '../browser/browserControlCoordinator.js';
import { TargetReviewCoordinator, type TargetReviewDecision } from '../authoring/targetReviewCoordinator.js';
import { ToolExecutionService } from '../tools/executionService.js';
import { ToolRegistry, type ToolDeps } from '../tools/registry.js';
import { fillFieldTool } from '../tools/fillField.js';
import { clickElementTool } from '../tools/clickElement.js';
import { OperationLog } from '../logging/operationLog.js';
import { makeLenientPolicy } from '../agent/policy.js';
import {
  cleanupOwnedChrome,
  launchVisibleChrome,
  type OwnedChrome,
} from '../browser/chromeLauncher.js';

const enabled = process.env.CHROME_SMOKE === '1';
const fixturePath = join(process.cwd(), 'test', 'fixtures', 'browser-smoke', 'form.html');
const thresholds = { priceDropHighPct: 0.5, priceDropGatePct: 0.7, stockChangeHighPct: 0.5 };

test('BrowserSessionManager preserves external Chrome and enforces v0.8 target-review browser invariants', { skip: !enabled, timeout: 90_000 }, async () => {
  const server = await startFixtureServer();
  const fixtureUrl = `http://127.0.0.1:${server.port}/form.html`;
  const external = await launchVisibleChrome();
  const externalDriver = new AgentBrowserDriver();
  const externalSession = `external-smoke-${Date.now()}`;
  const scratch = await mkdtemp(join(tmpdir(), 'sellgent-browser-smoke-'));
  let managed: OwnedChrome | undefined;
  let manager: BrowserSessionManager | undefined;

  try {
    await externalDriver.connect(externalSession, external.endpoint);
    await externalDriver.open(fixtureUrl, { sessionName: externalSession });
    assert.equal((await externalDriver.observe({ sessionName: externalSession })).complete, true);

    const driver = new AgentBrowserDriver();
    manager = new BrowserSessionManager({
      driver,
      dependencies: {
        launcher: async (config, signal) => {
          managed = await launchVisibleChrome(config, signal);
          return managed;
        },
        cleanup: cleanupOwnedChrome,
      },
    });

    await manager.ensureReady();
    assert.equal(manager.getState(), 'READY');
    assert.ok(managed?.pid);
    manager.activateAgent();
    let permit = manager.issueAgentActionPermit();
    assert.equal((await manager.run({ kind: 'open', url: fixtureUrl }, permit)).status, 'executed');

    const reviews = new TargetReviewCoordinator(driver);
    const coordinator = new BrowserControlCoordinator(manager, { decisionSource: { waitForDecision: async () => 'cancel' } });
    const registry = new ToolRegistry();
    registry.register(fillFieldTool);
    registry.register(clickElementTool);
    const log = new OperationLog(join(scratch, 'operations.jsonl'));
    let targetDecision: TargetReviewDecision = 'approve';
    let writeDecision = 'yes';
    const service = new ToolExecutionService({
      registry,
      toolDeps: { product: { get: async () => null }, order: {} } as unknown as ToolDeps,
      policy: makeLenientPolicy(),
      thresholds,
      ask: async () => writeDecision,
      log,
      control: { authorize: () => ({ ok: true }) },
      browser: {
        session: manager,
        driver,
        coordinator,
        targetReview: reviews,
        askTargetDecision: async () => targetDecision,
      },
    });

    // Overlay lifecycle is strict: it affects no form state, DOM mutation counter, or fixture request.
    const beforeOverlay = await manager.observe(permit);
    const target = targetOf(beforeOverlay, 'textbox', 'Display name');
    const stateBeforeOverlay = visibleState(beforeOverlay);
    const requestsBeforeOverlay = server.requests;
    const highlight = await driver.highlightTarget(target, { sessionName: manager.getSessionName() });
    assert.equal(await driver.clearHighlight(highlight, { sessionName: manager.getSessionName() }), 'cleared');
    permit = manager.issueAgentActionPermit();
    const afterOverlay = await manager.observe(permit);
    assert.equal(visibleState(afterOverlay), stateBeforeOverlay);
    assert.equal(server.requests, requestsBeforeOverlay);

    // An identity captured before deterministic replacement cannot review or act on the replacement.
    const oldSave = targetOf(afterOverlay, 'button', 'Save changes');
    const replace = findRef(afterOverlay, 'button', 'Replace save control');
    assert.equal((await manager.run({ kind: 'click', ref: replace }, permit)).status, 'executed');
    const stale = await reviews.review({
      actionId: 'stale-save', sessionId: manager.getSessionId(), browserGeneration: manager.getGeneration(), target: oldSave,
      context: { sessionName: manager.getSessionName() }, decide: async () => 'approve',
    });
    assert.equal(stale.status, 'stale');
    permit = manager.issueAgentActionPermit();
    assert.match(visibleState(await manager.observe(permit)), /Inputs: 0; Submits: 0/);

    // Target approval is independent of the write gate: denial leaves the page untouched.
    writeDecision = 'no';
    const denied = await service.execute(executionRequest('fill-denied', 'fill_field', { element_description: 'display name field', value: 'Denied User' }));
    assert.equal(denied.status, 'cancelled');
    permit = manager.issueAgentActionPermit();
    assert.match(visibleState(await manager.observe(permit)), /Inputs: 0; Submits: 0/);

    // Approving both gates produces exactly one fill effect.
    writeDecision = 'yes';
    const filled = await service.execute(executionRequest('fill-approved', 'fill_field', { element_description: 'display name field', value: 'Smoke User' }));
    assert.equal(filled.status, 'executed');
    permit = manager.issueAgentActionPermit();
    assert.match(visibleState(await manager.observe(permit)), /Inputs: 1; Submits: 0/);

    // The same two-gate invariant applies to clicks: target approval plus write denial has no effect.
    writeDecision = 'no';
    const deniedClick = await service.execute(executionRequest('save-denied', 'click_element', { element_description: 'save changes button' }));
    assert.equal(deniedClick.status, 'cancelled');
    permit = manager.issueAgentActionPermit();
    assert.match(visibleState(await manager.observe(permit)), /Inputs: 1; Submits: 0/);

    // A correction returns before the write gate and requires a fresh target review to make a change.
    writeDecision = 'yes';
    targetDecision = { kind: 'correction', text: 'Use the save button after reviewing the updated field.' };
    const corrected = await service.execute(executionRequest('save-corrected', 'click_element', { element_description: 'save changes button' }));
    assert.equal(corrected.status, 'cancelled');
    permit = manager.issueAgentActionPermit();
    assert.match(visibleState(await manager.observe(permit)), /Inputs: 1; Submits: 0/);

    targetDecision = 'approve';
    const saved = await service.execute(executionRequest('save-fresh-target', 'click_element', { element_description: 'save changes button' }));
    assert.equal(saved.status, 'executed');
    permit = manager.issueAgentActionPermit();
    const afterSave = await manager.observe(permit);
    assert.match(pageText(afterSave), /Saved:\s*Smoke User/i);
    assert.match(visibleState(afterSave), /Inputs: 1; Submits: 1/);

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
    await rm(scratch, { recursive: true, force: true });
  }
});

function executionRequest(actionId: string, toolName: 'fill_field' | 'click_element', rawArguments: unknown) {
  return { actionId, runId: 'browser-smoke-run', source: { kind: 'conversation' as const, goalDigest: 'browser-smoke' }, rawInstructionDigest: 'browser-smoke', toolCallId: `${actionId}-call`, toolName, rawArguments };
}

function findRef(page: PageObservation, role: string, name: string): string {
  const found = Object.entries(page.refs).find(([, node]) => node.role === role && node.name === name);
  assert.ok(found, `Expected ${role} named ${name} in the visible fixture`);
  return found[0];
}

function targetOf(page: PageObservation, role: string, name: string) {
  const ref = findRef(page, role, name);
  const target = page.targets?.[ref];
  assert.ok(target, `Expected strict target identity for ${name}`);
  return target;
}

function pageText(page: PageObservation): string {
  return [
    ...(page.text ?? []),
    ...Object.values(page.refs).flatMap((node) => [node.name, node.value]),
  ].filter((value): value is string => typeof value === 'string').join('\n');
}

function visibleState(page: PageObservation): string {
  const state = pageText(page).match(/Inputs:\s*\d+;\s*Submits:\s*\d+;\s*DOM mutations:\s*\d+/i)?.[0];
  assert.ok(state, 'Expected fixture state to be visible');
  return state;
}

async function startFixtureServer(): Promise<{ port: number; requests: number; close(): Promise<void> }> {
  const html = await readFile(fixturePath);
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(html);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fixture server did not bind to a local port');
  return { port: address.port, get requests() { return requests; }, close: () => closeServer(server) };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
