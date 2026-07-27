import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { makeLenientPolicy } from '../agent/policy.js';
import { OperationLog } from '../logging/operationLog.js';
import { UnknownWriteError } from '../platform/writeOutcome.js';
import type { Tool, ToolDeps } from './registry.js';
import { ToolRegistry } from './registry.js';
import { ToolExecutionService, type GovernedExecutionRuntime, type ToolExecutionControl, type ToolExecutionRequest, type ToolExecutionResult } from './executionService.js';
import type { BoundGovernedAction } from '../governance/actionBinder.js';
import { BrowserSessionManager } from '../browser/browserSessionManager.js';
import { BrowserControlCoordinator } from '../browser/browserControlCoordinator.js';
import { TargetReviewCoordinator } from '../authoring/targetReviewCoordinator.js';
import type { BrowserDriver, PageObservation } from '../platform/browserDriver.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import type { OwnedChrome } from '../browser/chromeLauncher.js';
import { navigateTool } from './navigate.js';
import { clickElementTool } from './clickElement.js';
import { fillFieldTool } from './fillField.js';

const thresholds = { priceDropHighPct: 0.5, priceDropGatePct: 0.7, stockChangeHighPct: 0.5 };
const request = (overrides: Partial<ToolExecutionRequest> = {}): ToolExecutionRequest => ({
  actionId: 'action-1', runId: 'run-1', source: { kind: 'conversation', goalDigest: 'goal' },
  rawInstructionDigest: 'instruction-digest', toolCallId: 'call-1', toolName: 'write', rawArguments: {}, ...overrides,
});

function denied(status: 'blocked' | 'stale' | 'replan_required' = 'blocked'): ToolExecutionControl {
  return { authorize: () => status === 'replan_required'
    ? { status, reason: 'human_intervention_resumed', freshObservation: {}, content: 'Replan required' }
    : { status, reason: status, content: status } };
}

async function service(tool: Tool<any>, control: ToolExecutionControl, ask: (prompt: string) => Promise<string> = async () => 'yes') {
  const dir = await mkdtemp(join(tmpdir(), 'execution-service-'));
  const registry = new ToolRegistry();
  registry.register(tool);
  const log = new OperationLog(join(dir, 'operations.jsonl'));
  return {
    dir, log,
    service: new ToolExecutionService({ registry, toolDeps: { product: { get: async () => null }, order: {} } as unknown as ToolDeps,
      policy: makeLenientPolicy(), thresholds, ask, log, control }),
  };
}

function browserPage(overrides: Partial<PageObservation> = {}): PageObservation {
  return { complete: true, url: 'https://shop.example.test/products', refs: { action: { role: 'button', name: 'Save changes' }, email: { role: 'textbox', name: 'Email address' } }, targets: {
    action: { observationId: 'observation-1', documentGeneration: 'document-1', nodeIdentity: 'node-action', targetToken: 'target-action', semanticFingerprint: 'fingerprint-action', pageDigest: 'page-1' },
    email: { observationId: 'observation-1', documentGeneration: 'document-1', nodeIdentity: 'node-email', targetToken: 'target-email', semanticFingerprint: 'fingerprint-email', pageDigest: 'page-1' },
  }, ...overrides };
}

class BrowserFake implements BrowserDriver {
  readonly observations: PageObservation[];
  readonly calls: string[] = [];
  constructor(...observations: PageObservation[]) { this.observations = observations; }
  async connect(): Promise<void> { this.calls.push('connect'); }
  async getConnectedEndpoint() { return { port: 45678, browserPath: '/devtools/browser/owned' }; }
  async observe(): Promise<PageObservation> {
    this.calls.push('observe');
    const page = this.observations.shift() ?? browserPage();
    if (page.targets && Object.keys(page.refs).every((ref) => ref in page.targets!)) return page;
    return {
      ...page,
      targets: Object.fromEntries(Object.entries(page.refs).map(([ref, node]) => [ref, {
        observationId: 'observation-1', documentGeneration: 'document-1', nodeIdentity: `${node.role ?? ''}:${node.name ?? ''}`,
        targetToken: `${node.role ?? ''}:${node.name ?? ''}`, semanticFingerprint: `${node.role ?? ''}:${node.name ?? ''}`,
        pageDigest: page.url,
      }])),
    };
  }
  async highlightTarget() { this.calls.push('highlight'); return { handle: 'highlight-1' }; }
  async clearHighlight() { this.calls.push('clear'); return 'cleared' as const; }
  async open(): Promise<{ status: 'executed' }> { this.calls.push('open'); return { status: 'executed' }; }
  async click(): Promise<{ status: 'executed' }> { this.calls.push('click'); return { status: 'executed' }; }
  async fill(): Promise<{ status: 'executed' }> { this.calls.push('fill'); return { status: 'executed' }; }
  async disconnect(): Promise<void> { this.calls.push('disconnect'); }
}

async function browserService(tool: Tool<any>, driver: BrowserFake, ask: (prompt: string) => Promise<string> = async () => 'yes') {
  const dir = await mkdtemp(join(tmpdir(), 'execution-browser-'));
  const registry = new ToolRegistry(); registry.register(tool);
  const log = new OperationLog(join(dir, 'operations.jsonl'));
  const process = new EventEmitter() as ChildProcess;
  Object.assign(process, { pid: 42, exitCode: null, killed: false });
  const owned: OwnedChrome = { instanceId: 'owned', process, pid: 42, profileDir: 'private-profile', endpoint: { port: 45678, browserPath: '/devtools/browser/owned' } };
  const session = new BrowserSessionManager({ driver, dependencies: { launcher: async () => owned, cleanup: async () => {}, randomId: () => 'session-1' } });
  const coordinator = new BrowserControlCoordinator(session, { decisionSource: { waitForDecision: async () => 'resume' } });
  return {
    dir,
    service: new ToolExecutionService({ registry, toolDeps: { product: { get: async () => null }, order: {} } as unknown as ToolDeps, policy: makeLenientPolicy(), thresholds, ask, log, control: { authorize: () => ({ ok: true }) }, browser: { session, driver, coordinator, targetReview: new TargetReviewCoordinator(driver), askTargetApproval: async ({ page, action, target }) => ask(`Review highlighted ${action} target "${target}" on ${page}. Proceed? (y/N) `).then((answer) => /^(y|yes)$/i.test(answer.trim())) } }),
  };
}

function writeTool(handler: () => Promise<unknown>, overrides: Partial<Tool<any>> = {}): Tool<any> {
  return {
    name: 'write', description: 'Write', kind: 'write', baseRisk: 'medium', jsonSchema: {}, argsSchema: z.object({}), handler,
    loadSubject: async () => ({ kind: 'browser', page: { origin: 'https://example.test', path: '/account' }, element: { description: 'Password field' } }),
    ...overrides,
  };
}


test('governed runtime orders every control before one handler and durable terminal', async () => {
  const events: string[] = [];
  let handlerCalls = 0;
  const tool = writeTool(async () => { events.push('handler'); handlerCalls++; return { success: true }; });
  const dir = await mkdtemp(join(tmpdir(), 'execution-governed-'));
  const registry = new ToolRegistry(); registry.register(tool);
  const log = new OperationLog(join(dir, 'operations.jsonl'));
  const binding = { context: { taskId: 'task-1' }, bindingDigest: 'binding', dispose: () => events.push('dispose'), withHandlerValues: async (f: any) => f(new Map([['price', 10]])) } as unknown as BoundGovernedAction;
  const runtime: GovernedExecutionRuntime = {
    refresh: async () => { events.push('refresh'); return { ok: true }; },
    propagateStale: async () => { events.push('propagate'); },
    bind: async () => { events.push('bind'); return binding; },
    handlerArgs: () => ({}),
    revalidate: async () => { events.push('revalidate'); return binding; },
    lineage: () => ({ taskId: 'task-1', semanticInputIds: ['price'], sourceRevisionIds: ['source@1'], artifactRefs: [{ artifactId: 'source', revision: 1 }], valueDecisionRefs: [{ artifactId: 'decision', revision: 1 }], sourceRefreshId: 'refresh', targetReviewId: 'review', gateDecisionId: 'gate', writeAuthorizationId: 'authorization' }),
    verify: async ({ attempt }) => { events.push('verify'); return { evidence: { recordType: 'verification_evidence', evidenceId: 'evidence', intentId: attempt.intentId, attemptId: attempt.attemptId, actionId: attempt.actionId, taskId: attempt.taskId, verdict: 'satisfied', reasonCode: 'observed' }, outcome: { status: 'success', actionId: attempt.actionId, evidenceId: 'evidence' } }; },
  };
  const execution = new ToolExecutionService({ registry, toolDeps: { product: { get: async () => null }, order: {} } as unknown as ToolDeps, policy: makeLenientPolicy(), thresholds, ask: async () => { events.push('confirm'); return 'yes'; }, log, control: { authorize: () => { events.push('authorize'); return { ok: true }; } }, governance: runtime });
  const result = await execution.execute(request());
  assert.equal(result.status, 'executed');
  assert.equal(handlerCalls, 1);
  assert.deepEqual(events, ['refresh', 'propagate', 'bind', 'authorize', 'confirm', 'authorize', 'revalidate', 'handler', 'verify', 'dispose']);
  assert.deepEqual((await log.load()).map(entry => entry.recordType), ['action_intent', 'action_attempt', 'verification_evidence', 'governed_terminal']);
  await rm(dir, { recursive: true, force: true });
});

test('recovery after an issued handler durably closes attempt evidence and terminal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'execution-governed-recovery-'));
  const registry = new ToolRegistry(); registry.register(writeTool(async () => ({ success: true })));
  const log = new OperationLog(join(dir, 'operations.jsonl'));
  const binding = { context: { taskId: 'task-1' }, bindingDigest: 'binding', dispose: () => {}, withHandlerValues: async (f: any) => f(new Map()) } as unknown as BoundGovernedAction;
  const runtime: GovernedExecutionRuntime = {
    refresh: async () => ({ ok: true }), propagateStale: async () => {}, bind: async () => binding, handlerArgs: () => ({}), revalidate: async () => binding,
    lineage: () => ({ taskId: 'task-1', semanticInputIds: ['value'], sourceRevisionIds: ['source@1'], artifactRefs: [{ artifactId: 'source', revision: 1 }], valueDecisionRefs: [{ artifactId: 'decision', revision: 1 }], sourceRefreshId: 'refresh', targetReviewId: 'review', gateDecisionId: 'gate', writeAuthorizationId: 'authorization' }),
    verify: async ({ attempt }) => ({ evidence: { recordType: 'verification_evidence', evidenceId: 'evidence', intentId: attempt.intentId, attemptId: attempt.attemptId, actionId: attempt.actionId, taskId: attempt.taskId, verdict: 'transport_unknown', reasonCode: 'human_intervention' }, outcome: { status: 'recovery_required', actionId: attempt.actionId, evidenceId: 'evidence', reasonCode: 'human_intervention', detail: 'Fresh recovery cycle required.' } }),
  };
  const execution = new ToolExecutionService({ registry, toolDeps: { product: { get: async () => null }, order: {} } as unknown as ToolDeps, policy: makeLenientPolicy(), thresholds, ask: async () => 'yes', log, control: { authorize: () => ({ ok: true }) }, governance: runtime });
  const result = await execution.execute(request());
  assert.equal(result.status, 'recovery_required');
  assert.deepEqual((await log.load()).map(record => record.recordType), ['action_intent', 'action_attempt', 'verification_evidence', 'governed_terminal']);
  await rm(dir, { recursive: true, force: true });
});

test('governed handler success remains a failure when external evidence is not satisfied', async () => {
  let handlerCalls = 0;
  const tool = writeTool(async () => { handlerCalls++; return { success: true }; });
  const dir = await mkdtemp(join(tmpdir(), 'execution-governed-evidence-failure-'));
  const registry = new ToolRegistry(); registry.register(tool);
  const log = new OperationLog(join(dir, 'operations.jsonl'));
  const binding = { context: { taskId: 'task-1' }, bindingDigest: 'binding', dispose: () => {}, withHandlerValues: async (f: any) => f(new Map()) } as unknown as BoundGovernedAction;
  const runtime: GovernedExecutionRuntime = {
    refresh: async () => ({ ok: true }), propagateStale: async () => {}, bind: async () => binding, handlerArgs: () => ({}), revalidate: async () => binding,
    lineage: () => ({ taskId: 'task-1', semanticInputIds: ['price'], sourceRevisionIds: ['source@1'], artifactRefs: [{ artifactId: 'source', revision: 1 }], valueDecisionRefs: [{ artifactId: 'decision', revision: 1 }], sourceRefreshId: 'refresh', targetReviewId: 'review', gateDecisionId: 'gate', writeAuthorizationId: 'authorization' }),
    verify: async ({ attempt }) => ({ evidence: { recordType: 'verification_evidence', evidenceId: 'evidence', intentId: attempt.intentId, attemptId: attempt.attemptId, actionId: attempt.actionId, taskId: attempt.taskId, verdict: 'not_satisfied', reasonCode: 'external_state_not_achieved' }, outcome: { status: 'failure', actionId: attempt.actionId, evidenceId: 'evidence', reasonCode: 'external_state_not_achieved' } }),
  };
  const execution = new ToolExecutionService({ registry, toolDeps: { product: { get: async () => null }, order: {} } as unknown as ToolDeps, policy: makeLenientPolicy(), thresholds, ask: async () => 'yes', log, control: { authorize: () => ({ ok: true }) }, governance: runtime });
  const result = await execution.execute(request());
  assert.equal(handlerCalls, 1);
  assert.equal(result.status, 'failed');
  assert.equal(result.status === 'failed' && result.reason, 'external_state_not_achieved');
  assert.deepEqual((await log.load()).map(entry => entry.recordType), ['action_intent', 'action_attempt', 'verification_evidence', 'governed_terminal']);
  await rm(dir, { recursive: true, force: true });
});

test('governed action cannot authorize a different selected tool or target', async () => {
  let handlerCalls = 0;
  const setup = await service(writeTool(async () => { handlerCalls++; return {}; }), { authorize: () => ({ ok: true }) });
  const runtime = {
    refresh: async () => ({ ok: true as const }), propagateStale: async () => {}, bind: async () => { throw new Error('must not bind mismatched action'); },
  } as unknown as GovernedExecutionRuntime;
  (setup.service as unknown as { deps: { governance?: GovernedExecutionRuntime } }).deps.governance = runtime;
  const result = await setup.service.execute(request({ governedAction: {
    semanticAction: 'fill', semanticTarget: 'different target', valueBindings: [],
    expectedEffect: { kind: 'object_status_equals', objectIdentity: 'different', status: 'done' }, verification: { kind: 'object_status_equals' },
  } }));
  assert.equal(result.status, 'unresolved');
  assert.equal(handlerCalls, 0);
  assert.equal((await setup.log.load()).length, 0);
  await rm(setup.dir, { recursive: true, force: true });
});

test('governed pre-intent failures cause zero writes and never legacy executed', async () => {
  for (const failAt of ['refresh', 'propagate', 'bind'] as const) {
    let handlerCalls = 0;
    const tool = writeTool(async () => { handlerCalls++; return { success: true }; });
    const dir = await mkdtemp(join(tmpdir(), 'execution-governed-failure-'));
    const registry = new ToolRegistry(); registry.register(tool);
    const log = new OperationLog(join(dir, 'operations.jsonl'));
    const runtime = {
      refresh: async () => failAt === 'refresh' ? { ok: false as const, result: { status: 'unresolved' as const, reason: 'refresh_failed', semanticInputIds: [], content: 'refresh_failed' } } : { ok: true as const },
      propagateStale: async () => { if (failAt === 'propagate') throw new Error('propagation_failed'); },
      bind: async () => { if (failAt === 'bind') throw new Error('binding_failed'); return {} as BoundGovernedAction; },
    } as unknown as GovernedExecutionRuntime;
    const execution = new ToolExecutionService({ registry, toolDeps: { product: { get: async () => null }, order: {} } as unknown as ToolDeps, policy: makeLenientPolicy(), thresholds, ask: async () => 'yes', log, control: { authorize: () => ({ ok: true }) }, governance: runtime });
    const result = await execution.execute(request());
    assert.notEqual(result.status, 'executed');
    assert.equal(handlerCalls, 0);
    assert.equal((await log.load()).length, 0);
    await rm(dir, { recursive: true, force: true });
  }
});

test('governed revalidation drift rejects before intent and handler', async () => {
  let handlerCalls = 0;
  const tool = writeTool(async () => { handlerCalls++; return { success: true }; });
  const setup = await service(tool, { authorize: () => ({ ok: true }) }, async () => 'yes');
  const binding = { context: { taskId: 'task-1' }, bindingDigest: 'binding', dispose: () => {}, withHandlerValues: async () => ({}) } as unknown as BoundGovernedAction;
  const runtime: GovernedExecutionRuntime = {
    refresh: async () => ({ ok: true }), propagateStale: async () => {}, bind: async () => binding, handlerArgs: () => ({}),
    revalidate: async () => { throw new Error('binding drift'); },
    lineage: () => { throw new Error('unreachable'); }, verify: async () => { throw new Error('unreachable'); },
  };
  (setup.service as unknown as { deps: { governance?: GovernedExecutionRuntime } }).deps.governance = runtime;
  const result = await setup.service.execute(request());
  assert.equal(result.status, 'unresolved');
  assert.equal(handlerCalls, 0);
  assert.equal((await setup.log.load()).length, 0);
  await rm(setup.dir, { recursive: true, force: true });
});

test('governed terminal append failure maps possible external effect to unknown', async () => {
  let handlerCalls = 0;
  const tool = writeTool(async () => { handlerCalls++; return { success: true }; });
  const setup = await service(tool, { authorize: () => ({ ok: true }) }, async () => 'yes');
  const binding = { context: { taskId: 'task-1' }, bindingDigest: 'binding', dispose: () => {}, withHandlerValues: async (f: any) => f(new Map()) } as unknown as BoundGovernedAction;
  const runtime: GovernedExecutionRuntime = {
    refresh: async () => ({ ok: true }), propagateStale: async () => {}, bind: async () => binding, handlerArgs: () => ({}), revalidate: async () => binding,
    lineage: () => ({ taskId: 'task-1', semanticInputIds: ['price'], sourceRevisionIds: ['source@1'], artifactRefs: [{ artifactId: 'source', revision: 1 }], valueDecisionRefs: [{ artifactId: 'decision', revision: 1 }], sourceRefreshId: 'refresh', targetReviewId: 'review', gateDecisionId: 'gate', writeAuthorizationId: 'authorization' }),
    verify: async ({ attempt }) => ({ evidence: { recordType: 'verification_evidence', evidenceId: 'evidence', intentId: attempt.intentId, attemptId: attempt.attemptId, actionId: attempt.actionId, taskId: attempt.taskId, verdict: 'satisfied', reasonCode: 'observed' }, outcome: { status: 'success', actionId: attempt.actionId, evidenceId: 'evidence' } }),
  };
  (setup.service as unknown as { deps: { governance?: GovernedExecutionRuntime; log: { append: (entry: unknown) => Promise<void> } } }).deps.governance = runtime;
  let appends = 0;
  (setup.service as unknown as { deps: { log: { append: (entry: unknown) => Promise<void> } } }).deps.log.append = async () => { if (++appends === 4) throw new Error('terminal append failed'); };
  const result = await setup.service.execute(request());
  assert.equal(result.status, 'unknown');
  assert.equal(handlerCalls, 1);
  await rm(setup.dir, { recursive: true, force: true });
});
test('initial blank observation permits the first navigation and fresh blocked landing waits for human replan', async () => {
  const driver = new BrowserFake(
    { complete: true, url: 'about:blank', refs: {} },
    { complete: true, url: 'about:blank', refs: {} },
    { complete: true, url: 'https://shop.example.test/login', refs: { password: { role: 'textbox', name: 'Password' } } },
    browserPage(),
  );
  const setup = await browserService(navigateTool, driver);
  const result = await setup.service.execute(request({ toolName: 'navigate_to', rawArguments: { url: 'https://shop.example.test/login' } }));
  assert.equal(result.status, 'replan_required');
  assert.equal(driver.calls.includes('open'), true);
  await rm(setup.dir, { recursive: true, force: true });
});

test('browser write reports audit append failure rather than an unrecorded success', async () => {
  const driver = new BrowserFake(browserPage(), browserPage(), browserPage(), browserPage());
  const setup = await browserService(clickElementTool, driver);
  (setup.service as unknown as { deps: { log: { append: () => Promise<void> } } }).deps.log.append = async () => { throw new Error('disk unavailable'); };
  const result = await setup.service.execute(request({ toolName: 'click_element', rawArguments: { element_description: 'save button' } }));
  assert.equal(result.status, 'failed');
  if (result.status === 'failed') assert.equal(result.reason, 'audit_append_failed');
  assert.equal(driver.calls.includes('click'), true);
  await rm(setup.dir, { recursive: true, force: true });
});

test('browser write without a target review coordinator fails closed before execution', async () => {
  const driver = new BrowserFake(browserPage());
  const dir = await mkdtemp(join(tmpdir(), 'execution-browser-no-review-'));
  const registry = new ToolRegistry(); registry.register(clickElementTool);
  const log = new OperationLog(join(dir, 'operations.jsonl'));
  const process = new EventEmitter() as ChildProcess;
  Object.assign(process, { pid: 42, exitCode: null, killed: false });
  const owned: OwnedChrome = { instanceId: 'owned', process, pid: 42, profileDir: 'private-profile', endpoint: { port: 45678, browserPath: '/devtools/browser/owned' } };
  const session = new BrowserSessionManager({ driver, dependencies: { launcher: async () => owned, cleanup: async () => {}, randomId: () => 'session-1' } });
  const coordinator = new BrowserControlCoordinator(session, { decisionSource: { waitForDecision: async () => 'resume' } });
  const execution = new ToolExecutionService({ registry, toolDeps: { product: { get: async () => null }, order: {} } as unknown as ToolDeps, policy: makeLenientPolicy(), thresholds, ask: async () => 'yes', log, control: { authorize: () => ({ ok: true }) }, browser: { session, driver, coordinator } });
  const result = await execution.execute(request({ toolName: 'click_element', rawArguments: { element_description: 'save button' } }));
  assert.equal(result.status, 'blocked');
  assert.equal((result as { reason?: string }).reason, 'browser_target_review_unavailable');
  assert.equal(driver.calls.includes('click'), false);
  await rm(dir, { recursive: true, force: true });
});

test('navigate_to requires human confirmation even when policy auto-approves', async () => {
  let prompts = 0;
  const driver = new BrowserFake({ complete: true, url: 'about:blank', refs: {} }, { complete: true, url: 'about:blank', refs: {} }, browserPage());
  const setup = await browserService(navigateTool, driver, async () => { prompts++; return 'no'; });
  const result = await setup.service.execute(request({ toolName: 'navigate_to', rawArguments: { url: 'https://shop.example.test/login' } }));
  assert.equal(result.status, 'cancelled');
  assert.equal(prompts, 1);
  assert.equal(driver.calls.includes('open'), false);
  await rm(setup.dir, { recursive: true, force: true });
});

test('browser write preview uses observed page and located target with redacted fill value', async () => {
  let prompt = '';
  const driver = new BrowserFake(browserPage(), browserPage(), browserPage(), browserPage());
  const setup = await browserService(fillFieldTool, driver, async (value) => { prompt = value; return 'yes'; });
  const result = await setup.service.execute(request({ toolName: 'fill_field', rawArguments: { element_description: 'email input', value: 'secret@example.test' } }));
  assert.equal(result.status, 'executed');
  assert.match(prompt, /https:\/\/shop\.example\.test\/products/);
  assert.match(prompt, /Email address/);
  assert.match(prompt, /<REDACTED VALUE>/);
  assert.doesNotMatch(prompt, /secret@example\.test/);
  await rm(setup.dir, { recursive: true, force: true });
});

test('browser write review passes a complete safe presentation without sensitive URL or fill data', async () => {
  let presentation: import('../authoring/targetReviewPresentation.js').TargetReviewPresentation | undefined;
  const driver = new BrowserFake(browserPage({ url: 'https://user:password@shop.example.test/orders/123?email=secret@example.test#token=sentinel' }), browserPage(), browserPage(), browserPage());
  const setup = await browserService(fillFieldTool, driver);
  (setup.service as unknown as { deps: { browser: { askTargetDecision: (input: import('../authoring/targetReviewPresentation.js').TargetReviewPresentation) => Promise<import('../authoring/targetReviewCoordinator.js').TargetReviewDecision> } } }).deps.browser.askTargetDecision = async (input) => {
    presentation = input;
    return 'approve';
  };
  const result = await setup.service.execute(request({ toolName: 'fill_field', rawArguments: { element_description: 'email input', value: 'secret@example.test' } }));
  assert.equal(result.status, 'executed');
  assert.ok(presentation);
  assert.equal(presentation.pageState, 'https://shop.example.test');
  assert.equal(presentation.proposedAction, 'Fill a field');
  assert.match(presentation.why, /highlighted target/);
  assert.equal(presentation.target, 'Email address');
  assert.equal(presentation.expectedImpact, 'The field value will change.');
  assert.match(presentation.writeAuthorizationWarning, /separate from write authorization/);
  const rendered = JSON.stringify(presentation);
  for (const secret of ['user', 'password', 'orders', '123', 'secret@example.test', 'sentinel']) assert.doesNotMatch(rendered, new RegExp(secret));
  await rm(setup.dir, { recursive: true, force: true });
});
test('browser write denial uses observed preview and does not execute the action', async () => {
  let prompt = '';
  const driver = new BrowserFake(browserPage(), browserPage());
  const setup = await browserService(clickElementTool, driver, async (value) => { prompt = value; return 'no'; });
  const result = await setup.service.execute(request({ toolName: 'click_element', rawArguments: { element_description: 'save button' } }));
  assert.equal(result.status, 'cancelled');
  assert.match(prompt, /Save changes/);
  assert.equal(driver.calls.includes('click'), false);
  await rm(setup.dir, { recursive: true, force: true });
});

for (const [label, page] of [
  ['login', { complete: true, url: 'https://shop.example.test/login', refs: { password: { role: 'textbox', name: 'Password' } } }],
  ['captcha', browserPage({ text: ['Complete CAPTCHA challenge'] })],
  ['OTP', browserPage({ text: ['Enter one-time passcode'] })],
  ['expired session', browserPage({ text: ['Your session has expired. Sign in again.'] })],
] as const) {
  test(`fresh ${label} signal after navigation routes through human replan`, async () => {
    const driver = new BrowserFake(browserPage(), page, browserPage());
    const setup = await browserService(navigateTool, driver);
    const result = await setup.service.execute(request({ toolName: 'navigate_to', rawArguments: { url: 'https://shop.example.test/next' } }));
    assert.equal(result.status, 'replan_required');
    await rm(setup.dir, { recursive: true, force: true });
  });
}

test('denial, stale permit, and replan prevent handler execution', async () => {
  for (const control of [denied('blocked'), denied('stale'), denied('replan_required')]) {
    let calls = 0;
    const setup = await service(writeTool(async () => { calls++; return {}; }), control);
    const result = await setup.service.execute(request());
    assert.notEqual(result.status, 'executed');
    assert.equal(calls, 0);
    await rm(setup.dir, { recursive: true, force: true });
  }
});

test('write authorization is checked again after confirmation', async () => {
  let authorizations = 0;
  let calls = 0;
  const control: ToolExecutionControl = { authorize: () => ++authorizations === 1
    ? { ok: true }
    : { status: 'stale', reason: 'stale_generation', content: 'Stale action' } };
  const setup = await service(writeTool(async () => { calls++; return {}; }), control);
  const result = await setup.service.execute(request());
  assert.equal(result.status, 'stale');
  assert.equal(authorizations, 2);
  assert.equal(calls, 0);
  await rm(setup.dir, { recursive: true, force: true });
});

test('unknown write has one handler attempt and one terminal audit', async () => {
  let calls = 0;
  const setup = await service(writeTool(async () => { calls++; throw new UnknownWriteError('network timeout'); }), { authorize: () => ({ ok: true }) });
  const result = await setup.service.execute(request());
  assert.equal(result.status, 'unknown');
  assert.match(result.content, /Do not retry automatically/);
  assert.equal(calls, 1);
  const entries = await setup.log.load();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].status, 'unknown');
  await rm(setup.dir, { recursive: true, force: true });
});

test('handler false result is failed and never audited as executed', async () => {
  const setup = await service(writeTool(async () => ({ success: false, error: 'Click failed' })), { authorize: () => ({ ok: true }) });
  const result = await setup.service.execute(request());
  assert.equal(result.status, 'failed');
  assert.equal((await setup.log.load())[0].status, 'failed');
  await rm(setup.dir, { recursive: true, force: true });
});

test('click and fill false results fail the browser task', async () => {
  for (const tool of [clickElementTool, fillFieldTool]) {
    const driver = new BrowserFake(browserPage(), browserPage(), browserPage());
    (driver as any).click = async () => ({ status: 'failed', error: 'click failed' });
    (driver as any).fill = async () => ({ status: 'failed', error: 'fill failed' });
    const setup = await browserService(tool, driver);
    const args = tool.name === 'fill_field'
      ? { element_description: 'email input', value: 'secret@example.test' }
      : { element_description: 'save button' };
    const result = await setup.service.execute(request({ toolName: tool.name, rawArguments: args }));
    assert.equal(result.status, 'failed');
    assert.deepEqual(result.browserOutcome, { status: 'failed', reason: 'target_not_achieved' });
    await rm(setup.dir, { recursive: true, force: true });
  }
});

test('audit redacts navigation credentials and sensitive argument fields', async () => {
  const tool: Tool<any> = { name: 'navigate_to', description: 'Navigate', kind: 'read', baseRisk: 'low', jsonSchema: {}, argsSchema: z.object({ url: z.string(), token: z.string(), otp: z.string() }), handler: async () => ({ success: true }) };
  const setup = await service(tool, { authorize: () => ({ ok: true }) });
  await setup.service.execute(request({ toolName: 'navigate_to', rawArguments: { url: 'https://user:password@example.test/path?token=sentinel-query', token: 'sentinel-token', otp: 'sentinel-otp' } }));
  const jsonl = JSON.stringify(await setup.log.load());
  for (const sentinel of ['password', 'sentinel-query', 'sentinel-token', 'sentinel-otp']) assert.doesNotMatch(jsonl, new RegExp(sentinel));
  assert.match(jsonl, /https:\/\/example\.test\/path#/);
  await rm(setup.dir, { recursive: true, force: true });
});


test('execute_skill false result is terminal failure, not executed', async () => {
  const tool: Tool<any> = { name: 'execute_skill', description: 'Run skill', kind: 'read', baseRisk: 'low', jsonSchema: {}, argsSchema: z.object({}), handler: async () => ({ success: false, error: 'Skill goal was not achieved' }) };
  const setup = await service(tool, { authorize: () => ({ ok: true }) });
  const result = await setup.service.execute(request({ toolName: 'execute_skill' }));
  assert.equal(result.status, 'failed');
  assert.equal((await setup.log.load())[0].status, 'failed');
  await rm(setup.dir, { recursive: true, force: true });
});
test('execute_skill is read orchestration and does not request confirmation', async () => {
  let confirms = 0;
  let calls = 0;
  const tool: Tool<any> = {
    name: 'execute_skill', description: 'Run skill', kind: 'read', baseRisk: 'low', jsonSchema: {}, argsSchema: z.object({}),
    handler: async () => { calls++; return { success: true }; },
  };
  const setup = await service(tool, { authorize: () => ({ ok: true }) }, async () => { confirms++; return 'yes'; });
  const result = await setup.service.execute(request({ toolName: 'execute_skill' }));
  assert.equal(result.status, 'executed');
  assert.equal(calls, 1);
  assert.equal(confirms, 0);
  await rm(setup.dir, { recursive: true, force: true });
});

test('execute_skill does not initialize a browser permit before nested actions', async () => {
  let handlerCalls = 0;
  const tool: Tool<any> = {
    name: 'execute_skill', description: 'Run skill', kind: 'read', baseRisk: 'low', jsonSchema: {}, argsSchema: z.object({}),
    handler: async () => { handlerCalls++; return { success: true }; },
  };
  const setup = await service(tool, { authorize: (_tool, permit) => {
    assert.equal(permit, undefined);
    return { ok: true };
  } });
  const result = await setup.service.execute(request({ toolName: 'execute_skill' }));
  assert.equal(result.status, 'executed');
  assert.equal(handlerCalls, 1);
  await rm(setup.dir, { recursive: true, force: true });
});

test('conversation and skill writes share confirmation and terminal sequence', async () => {
  const events: string[] = [];
  const tool = writeTool(async () => { events.push('handler'); return { success: true }; });
  const dir = await mkdtemp(join(tmpdir(), 'execution-service-parity-'));
  const registry = new ToolRegistry();
  registry.register(tool);
  const log = new OperationLog(join(dir, 'operations.jsonl'));
  const execution = new ToolExecutionService({
    registry,
    toolDeps: { product: { get: async () => null }, order: {} } as unknown as ToolDeps,
    policy: makeLenientPolicy(), thresholds,
    ask: async () => { events.push('confirm'); return 'yes'; },
    log,
    control: { authorize: () => ({ ok: true }) },
  });
  for (const source of ['conversation', 'skill'] as const) {
    await execution.execute(request({ actionId: `${source}-action`, source: { kind: source, goalDigest: 'goal' } }));
  }
  assert.deepEqual(events, ['confirm', 'handler', 'confirm', 'handler']);
  const entries = await log.load();
  assert.deepEqual(entries.map((entry) => entry.recordType === 'write_operation' ? entry.source?.kind : undefined), ['conversation', 'skill']);
  await rm(dir, { recursive: true, force: true });
});

test('browser preview redacts values and product preview retains product rendering', async () => {
  let browserPrompt = '';
  const browser = await service(writeTool(async () => ({}), { name: 'fill_field' }), { authorize: () => ({ ok: true }) }, async (prompt: string) => { browserPrompt = prompt; return 'yes'; });
  await browser.service.execute(request({ toolName: 'fill_field', rawArguments: { element_description: 'Password field', value: 'secret-value' } }));
  assert.match(browserPrompt, /Password field/);
  assert.match(browserPrompt, /<REDACTED VALUE>/);
  assert.doesNotMatch(browserPrompt, /secret-value/);
  await rm(browser.dir, { recursive: true, force: true });

  let productPrompt = '';
  const product = await service(writeTool(async () => ({}), {
    baseRisk: 'high',
    loadSubject: async () => ({ kind: 'product', current: { id: 'SKU-1', title: 'Shirt', price: 10, stock: 2 } }),
    buildPreview: () => ({ kind: 'product', action: 'Update price', productId: 'SKU-1', productTitle: 'Shirt', field: 'Price', currentValue: '$10', targetValue: '$9' }),
  }), { authorize: () => ({ ok: true }) }, async (prompt: string) => { productPrompt = prompt; return 'yes'; });
  await product.service.execute(request({ toolName: 'write' }));
  assert.match(productPrompt, /SKU-1/);
  assert.match(productPrompt, /\$10.*\$9/);
  await rm(product.dir, { recursive: true, force: true });
});

test('ambiguous browser targets never prompt or execute', async () => {
  let confirms = 0;
  const ambiguous = browserPage({ refs: {
    first: { role: 'button', name: 'Save draft' },
    second: { role: 'button', name: 'Save and publish' },
  } });
  const driver = new BrowserFake(ambiguous, ambiguous, ambiguous);
  const setup = await browserService(clickElementTool, driver, async () => { confirms++; return 'yes'; });
  const result = await setup.service.execute(request({ toolName: 'click_element', rawArguments: { element_description: 'save button' } }));
  assert.equal(result.status, 'blocked');
  assert.equal(confirms, 0);
  assert.equal(driver.calls.includes('click'), false);
  await rm(setup.dir, { recursive: true, force: true });
});

test('target correction returns a structured revised authoring outcome without executing the old write', async () => {
  const driver = new BrowserFake(browserPage(), browserPage(), browserPage());
  const setup = await browserService(clickElementTool, driver);
  (setup.service as unknown as { deps: { browser: { askTargetDecision: () => Promise<unknown>; onTargetCorrection: () => Promise<unknown> } } }).deps.browser.askTargetDecision = async () => ({ kind: 'correction', text: 'Use the final submit button.' });
  (setup.service as unknown as { deps: { browser: { onTargetCorrection: () => Promise<unknown> } } }).deps.browser.onTargetCorrection = async () => ({ status: 'candidate_ready', candidate: { candidateId: 'candidate-1', revision: 2 }, preview: 'Name: submit-form' });
  const result = await setup.service.execute(request({ toolName: 'click_element', rawArguments: { element_description: 'save button' } }));
  assert.equal(result.status, 'authoring_corrected');
  if (result.status === 'authoring_corrected') {
    assert.equal(result.authoring.status, 'candidate_ready');
    assert.equal((result.authoring as any).candidate.revision, 2);
  }
  assert.equal(driver.calls.includes('click'), false);
  await rm(setup.dir, { recursive: true, force: true });
});

test('a changed semantic target after confirmation is blocked before click', async () => {
  const stable = browserPage({ refs: { save: { role: 'button', name: 'Save changes' } }, targets: undefined });
  const changed = browserPage({ refs: { save: { role: 'button', name: 'Save account' } }, targets: undefined });
  const driver = new BrowserFake(stable, stable, stable, changed);
  const setup = await browserService(clickElementTool, driver);
  const result = await setup.service.execute(request({ toolName: 'click_element', rawArguments: { element_description: 'save button' } }));
  assert.equal(result.status, 'stale');
  assert.equal(driver.calls.includes('click'), false);
  await rm(setup.dir, { recursive: true, force: true });
});

test('a refreshed ref for the same semantic target can execute', async () => {
  const stable = browserPage({ refs: { old: { role: 'button', name: 'Save changes' } }, targets: undefined });
  const refreshed = browserPage({ refs: { fresh: { role: 'button', name: 'Save changes' } }, targets: undefined });
  const driver = new BrowserFake(stable, stable, stable, refreshed, refreshed, refreshed);
  const setup = await browserService(clickElementTool, driver);
  const result = await setup.service.execute(request({ toolName: 'click_element', rawArguments: { element_description: 'save button' } }));
  assert.equal(result.status, 'executed');
  assert.equal(driver.calls.includes('click'), true);
  await rm(setup.dir, { recursive: true, force: true });
});
