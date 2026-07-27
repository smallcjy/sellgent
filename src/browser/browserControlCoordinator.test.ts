import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import type { ChildProcess } from 'node:child_process';
import {
  BrowserControlCoordinator,
  buildHumanInterventionInstruction,
  type HumanControlDecision,
  type HumanControlEvent,
} from './browserControlCoordinator.js';
import { BrowserSessionError, BrowserSessionManager } from './browserSessionManager.js';
import type { OwnedChrome } from './chromeLauncher.js';
import type { BrowserDriver, PageObservation } from '../platform/browserDriver.js';
import type { BlockingAssessment } from './blockingStateDetector.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function page(overrides: Partial<PageObservation> = {}): PageObservation {
  return {
    complete: true, url: 'https://shop.example.test/products',
    refs: { save: { role: 'button', name: 'Save' } }, ...overrides,
  };
}

class FakeDriver implements BrowserDriver {
  readonly calls: string[] = [];
  readonly observations: PageObservation[] = [page()];
  observeError: Error | undefined;

  async connect(): Promise<void> { this.calls.push('connect'); }
  async getConnectedEndpoint() { return { port: 45678, browserPath: '/devtools/browser/owned' }; }
  async observe(): Promise<PageObservation> {
    this.calls.push('observe');
    if (this.observeError) throw this.observeError;
    return this.observations.shift() ?? page();
  }
  async highlightTarget() { this.calls.push('highlight'); return { handle: 'highlight-1' }; }
  async clearHighlight() { this.calls.push('clear'); return 'cleared' as const; }
  async open(): Promise<{ status: 'executed' }> { this.calls.push('open'); return { status: 'executed' }; }
  async click(): Promise<{ status: 'executed' }> { this.calls.push('click'); return { status: 'executed' }; }
  async fill(): Promise<{ status: 'executed' }> { this.calls.push('fill'); return { status: 'executed' }; }
  async disconnect(): Promise<void> { this.calls.push('disconnect'); }
}

function session(driver: FakeDriver): BrowserSessionManager {
  const process = new EventEmitter() as ChildProcess;
  Object.assign(process, { pid: 42, exitCode: null, killed: false });
  const chrome: OwnedChrome = {
    instanceId: 'owned', process, pid: 42, profileDir: 'private-profile',
    endpoint: { port: 45678, browserPath: '/devtools/browser/owned' },
  };
  return new BrowserSessionManager({
    driver,
    dependencies: { launcher: async () => chrome, cleanup: async () => {}, randomId: () => 'session-1' },
  });
}

class Decisions {
  private readonly queue: Array<HumanControlDecision | ReturnType<typeof deferred<HumanControlDecision>>> = [];
  push(decision: HumanControlDecision): void { this.queue.push(decision); }
  defer() { const next = deferred<HumanControlDecision>(); this.queue.push(next); return next; }
  async waitForDecision(): Promise<HumanControlDecision> {
    const next = this.queue.shift();
    if (!next) throw new Error('no decision');
    return typeof next === 'string' ? next : next.promise;
  }
}

async function active(driver: FakeDriver) {
  const result = session(driver);
  await result.ensureReady();
  result.activateAgent();
  return result;
}

const blocked: BlockingAssessment = { kind: 'blocked', reason: 'captcha', evidence: [{ signal: 'captcha_signal' }] };

describe('BrowserControlCoordinator', () => {
  it('observes first after resume and requires replanning without executing an action', async () => {
    const driver = new FakeDriver();
    driver.observations.push(page());
    const manager = await active(driver);
    const decisions = new Decisions(); decisions.push('resume');
    const events: HumanControlEvent[] = [];
    const coordinator = new BrowserControlCoordinator(manager, { decisionSource: decisions, onEvent: (event) => events.push(event) });

    const result = await coordinator.coordinate(blocked);

    assert.equal(result.status, 'replan_required');
    assert.equal(driver.calls.filter((call) => call === 'observe').length, 2);
    assert.equal(driver.calls.includes('open') || driver.calls.includes('click') || driver.calls.includes('fill'), false);
    assert.deepEqual(events.map((event) => event.type), ['waiting_for_human', 'resume_requested', 'resuming', 'replan_required']);
    assert.ok(events.every((event) => event.runId === 'browser-task'));
    assert.equal(manager.getState(), 'AGENT_ACTIVE');
  });

  it('returns to human wait with a new generation when the fresh observation remains blocked', async () => {
    const driver = new FakeDriver();
    driver.observations.push(page({ text: ['Complete the CAPTCHA challenge'] }), page());
    const manager = await active(driver);
    const decisions = new Decisions(); decisions.push('resume'); decisions.push('resume');
    const events: HumanControlEvent[] = [];
    const coordinator = new BrowserControlCoordinator(manager, { decisionSource: decisions, onEvent: (event) => events.push(event) });

    assert.equal((await coordinator.coordinate(blocked)).status, 'replan_required');
    assert.deepEqual(events.map((event) => event.type), [
      'waiting_for_human', 'resume_requested', 'resuming', 'waiting_again',
      'waiting_for_human', 'resume_requested', 'resuming', 'replan_required',
    ]);
    assert.deepEqual(events.filter((event) => event.type === 'waiting_for_human').map((event) => event.generation), [1, 2]);
  });

  it('cancels for a human decision or abort and terminally blocks commands', async () => {
    const driver = new FakeDriver();
    const manager = await active(driver);
    const stale = manager.issueAgentActionPermit();
    const decisions = new Decisions(); decisions.push('cancel');
    const coordinator = new BrowserControlCoordinator(manager, { decisionSource: decisions });
    assert.equal((await coordinator.coordinate(blocked)).status, 'cancelled');
    await assert.rejects(() => manager.run({ kind: 'click', ref: 'save' }, stale), BrowserSessionError);

    const abortedManager = await active(new FakeDriver());
    const abortedDecisions = new Decisions(); const pending = abortedDecisions.defer();
    const abort = new AbortController();
    const pendingResult = new BrowserControlCoordinator(abortedManager, { decisionSource: abortedDecisions }).coordinate(blocked, abort.signal);
    abort.abort(); pending.resolve('resume');
    assert.equal((await pendingResult).status, 'cancelled');
    assert.equal(abortedManager.getState(), 'FAILED');
  });

  it('fails with session_lost when resume observation fails', async () => {
    const driver = new FakeDriver();
    const manager = await active(driver);
    driver.observeError = new Error('connection lost');
    const decisions = new Decisions(); decisions.push('resume');
    assert.equal((await new BrowserControlCoordinator(manager, { decisionSource: decisions }).coordinate(blocked)).status, 'session_lost');
    assert.equal(manager.getState(), 'FAILED');
  });

  it('rejects delayed stale action permits after entering human wait', async () => {
    const driver = new FakeDriver();
    const manager = await active(driver);
    const stale = manager.issueAgentActionPermit();
    const decisions = new Decisions(); decisions.push('cancel');
    await new BrowserControlCoordinator(manager, { decisionSource: decisions }).coordinate(blocked);
    await assert.rejects(() => manager.run({ kind: 'click', ref: 'save' }, stale), BrowserSessionError);
    assert.equal(driver.calls.includes('click'), false);
  });

  it('uses one winner when resume and abort race', async () => {
    const driver = new FakeDriver();
    const manager = await active(driver);
    const decisions = new Decisions(); const pending = decisions.defer();
    const abort = new AbortController();
    const coordinator = new BrowserControlCoordinator(manager, { decisionSource: decisions });
    const result = coordinator.coordinate(blocked, abort.signal);
    abort.abort(); pending.resolve('resume');
    assert.equal((await result).status, 'cancelled');
    assert.equal(manager.getState(), 'FAILED');
  });

  it('only exposes resume and cancel instructions', () => {
    const instruction = buildHumanInterventionInstruction();
    assert.match(instruction, /resume/);
    assert.match(instruction, /cancel/);
    assert.doesNotMatch(instruction, /https?:|ref|value|password|captcha/i);
  });
});
