import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import type { ChildProcess } from 'node:child_process';
import {
  BrowserSessionError,
  BrowserSessionManager,
} from './browserSessionManager.js';
import type { OwnedChrome } from './chromeLauncher.js';
import type { BrowserDriver, PageObservation } from '../platform/browserDriver.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function owned(pid = 42): OwnedChrome {
  const process = new EventEmitter() as ChildProcess;
  Object.assign(process, { pid, exitCode: null, killed: false });
  return {
    instanceId: 'owned-instance', process, pid, profileDir: 'private-profile',
    endpoint: { port: 45678, browserPath: '/devtools/browser/owned' },
  };
}

function observation(): PageObservation {
  return { complete: true, url: 'https://example.test', refs: {} };
}

class FakeDriver implements BrowserDriver {
  readonly calls: string[] = [];
  connected = { port: 45678, browserPath: '/devtools/browser/owned' };
  actionResult: { status: 'executed' | 'failed' | 'unknown'; error?: string } = { status: 'executed' };
  openDelay: ReturnType<typeof deferred<void>> | undefined;

  async connect(): Promise<void> { this.calls.push('connect'); }
  async getConnectedEndpoint() { this.calls.push('identity'); return this.connected; }
  async observe() { this.calls.push('observe'); return observation(); }
  async highlightTarget() { this.calls.push('highlight'); return { handle: 'highlight-1' }; }
  async clearHighlight() { this.calls.push('clear'); return 'cleared' as const; }
  async open(): Promise<{ status: 'executed' | 'failed' | 'unknown'; error?: string }> {
    this.calls.push('open');
    await this.openDelay?.promise;
    return this.actionResult;
  }
  async click(): Promise<{ status: 'executed' | 'failed' | 'unknown'; error?: string }> { this.calls.push('click'); return this.actionResult; }
  async fill(): Promise<{ status: 'executed' | 'failed' | 'unknown'; error?: string }> { this.calls.push('fill'); return this.actionResult; }
  async disconnect(): Promise<void> { this.calls.push('disconnect'); }
}

function manager(driver = new FakeDriver(), chrome = owned()) {
  let cleanupCalls = 0;
  return {
    driver,
    get cleanupCalls() { return cleanupCalls; },
    session: new BrowserSessionManager({
      driver,
      dependencies: {
        launcher: async () => chrome,
        cleanup: async () => { cleanupCalls++; },
        randomId: () => 'session-1',
      },
    }),
  };
}

async function activeSession() {
  const harness = manager();
  await harness.session.ensureReady();
  harness.session.activateAgent();
  return harness;
}

describe('BrowserSessionManager', () => {
  it('publishes startup and ready transitions with the active run ID', async () => {
    const events: Array<{ state: string; runId?: string }> = [];
    const driver = new FakeDriver();
    const session = new BrowserSessionManager({
      driver,
      dependencies: {
        launcher: async () => owned(), cleanup: async () => {}, randomId: () => 'session-1',
        onState: (state, _generation, _reason, runId) => events.push({ state, runId }),
      },
    });
    session.setActiveRun('run-123');
    await session.ensureReady();
    assert.deepEqual(events, [{ state: 'STARTING', runId: 'run-123' }, { state: 'READY', runId: 'run-123' }]);
  });

  it('enforces the state matrix and permits agent actions only while active', async () => {
    const { session, driver } = manager();
    await assert.rejects(() => session.run({ kind: 'open', url: 'https://example.test' }, {
      sessionId: 'session-1', generation: 0, purpose: 'agent_action',
    }), BrowserSessionError);
    await session.ensureReady();
    const readyPermit = session.issueAgentActionPermit();
    await session.run({ kind: 'open', url: 'https://example.test' }, readyPermit);
    session.activateAgent();
    await session.enterHumanWait('captcha');
    await assert.rejects(() => session.run({ kind: 'open', url: 'https://example.test' }, readyPermit), BrowserSessionError);
    assert.equal(driver.calls.filter((call) => call === 'open').length, 1);
  });

  it('executes submitted commands in strict serial order', async () => {
    const { session, driver } = await activeSession();
    const first = deferred<void>();
    driver.openDelay = first;
    const permit = session.issueAgentActionPermit();
    const one = session.run({ kind: 'open', url: 'https://one.test' }, permit);
    const two = session.run({ kind: 'click', ref: 'button-1' }, permit);
    await Promise.resolve();
    assert.deepEqual(driver.calls.slice(-1), ['open']);
    first.resolve();
    await Promise.all([one, two]);
    assert.deepEqual(driver.calls.slice(-2), ['open', 'click']);
  });

  it('rejects stale permits before any driver call', async () => {
    const { session, driver } = await activeSession();
    const permit = session.issueAgentActionPermit();
    await session.enterHumanWait('captcha');
    const baseline = driver.calls.length;
    await assert.rejects(() => session.run({ kind: 'click', ref: 'submit' }, permit), BrowserSessionError);
    assert.equal(driver.calls.length, baseline);
  });

  it('atomically invalidates queued and late commands when entering human wait', async () => {
    const { session, driver } = await activeSession();
    const gate = deferred<void>();
    driver.openDelay = gate;
    const permit = session.issueAgentActionPermit();
    const inFlight = session.run({ kind: 'open', url: 'https://one.test' }, permit);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(driver.calls.at(-1), 'open');
    const queued = session.run({ kind: 'click', ref: 'late' }, permit);
    const queuedRejected = assert.rejects(queued, BrowserSessionError);
    const wait = session.enterHumanWait('two_factor');
    gate.resolve();
    await inFlight;
    await wait;
    await queuedRejected;
    assert.equal(session.getState(), 'WAITING_FOR_HUMAN');
    assert.equal(driver.calls.filter((call) => call === 'click').length, 0);
  });

  it('allows only a coordinator resume observation during RESUMING', async () => {
    const { session, driver } = await activeSession();
    await session.enterHumanWait('login_required');
    session.beginResume();
    const resume = session.issueResumeObservationPermit();
    await session.observe(resume);
    await assert.rejects(() => session.run({ kind: 'click', ref: 'submit' }, {
      sessionId: session.getSessionId(), generation: session.getGeneration(), purpose: 'agent_action',
    }), BrowserSessionError);
    assert.equal(driver.calls.filter((call) => call === 'observe').length, 2);
    assert.equal(driver.calls.filter((call) => call === 'click').length, 0);
  });

  it('fails startup when agent-browser connects to a different owned Chrome port', async () => {
    const chrome = owned();
    const driver = new FakeDriver();
    driver.connected = { port: 45679, browserPath: '/devtools/browser/not-owned' };
    const harness = manager(driver, chrome);
    await assert.rejects(() => harness.session.ensureReady(), BrowserSessionError);
    assert.equal(harness.session.getState(), 'FAILED');
    assert.deepEqual(driver.calls, ['connect', 'identity', 'disconnect']);
    assert.equal(harness.cleanupCalls, 1);
  });

  it('accepts agent-browser canonicalizing the browser WebSocket path on the owned Chrome port', async () => {
    const driver = new FakeDriver();
    driver.connected = { port: 45678, browserPath: '/devtools/browser/canonicalized' };
    const harness = manager(driver, owned());
    await harness.session.ensureReady();
    assert.equal(harness.session.getState(), 'READY');
    assert.deepEqual(driver.calls, ['connect', 'identity', 'observe']);
  });

  it('preserves an unknown write outcome without retrying', async () => {
    const { session, driver } = await activeSession();
    driver.actionResult = { status: 'unknown', error: 'connection dropped' };
    const result = await session.run({ kind: 'fill', ref: 'field', value: 'secret' }, session.issueAgentActionPermit());
    assert.equal(result.status, 'unknown');
    assert.equal(driver.calls.filter((call) => call === 'fill').length, 1);
  });

  it('starts a fresh owned browser after close', async () => {
    let ids = 0;
    const driver = new FakeDriver();
    const session = new BrowserSessionManager({
      driver,
      dependencies: { launcher: async () => owned(), cleanup: async () => {}, randomId: () => `session-${++ids}` },
    });
    await session.ensureReady();
    const first = session.getSessionId();
    await session.close();
    await session.ensureReady();
    assert.notEqual(session.getSessionId(), first);
    assert.equal(session.getState(), 'READY');
  });

  it('disconnects and cleans up only its owned process, idempotently', async () => {
    const chrome = owned();
    const harness = manager(new FakeDriver(), chrome);
    await harness.session.ensureReady();
    await harness.session.close();
    await harness.session.close();
    assert.equal(harness.driver.calls.filter((call) => call === 'disconnect').length, 1);
    assert.equal(harness.cleanupCalls, 1);

    const unowned = owned();
    Object.assign(unowned.process, { pid: 99 });
    const rejected = manager(new FakeDriver(), unowned);
    await assert.rejects(() => rejected.session.ensureReady(), BrowserSessionError);
    assert.equal(rejected.cleanupCalls, 0);
  });
});
