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
import { ToolExecutionService, type ToolExecutionControl, type ToolExecutionRequest, type ToolExecutionResult } from './executionService.js';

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

function writeTool(handler: () => Promise<unknown>, overrides: Partial<Tool<any>> = {}): Tool<any> {
  return {
    name: 'write', description: 'Write', kind: 'write', baseRisk: 'medium', jsonSchema: {}, argsSchema: z.object({}), handler,
    loadSubject: async () => ({ kind: 'browser', page: { origin: 'https://example.test', path: '/account' }, element: { description: 'Password field' } }),
    ...overrides,
  };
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
