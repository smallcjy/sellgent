import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, writeFile } from 'node:fs/promises';
import { rm } from 'node:fs/promises';
import { z } from 'zod';
import { OperationLog } from '../logging/operationLog.js';
import { ToolExecutionService, type ToolExecutionRequest } from '../tools/executionService.js';
import { ToolRegistry, type Tool, type ToolDeps } from '../tools/registry.js';
import { makeLenientPolicy } from '../agent/policy.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { InMemoryEphemeralRuntimeInputChannel } from '../authoring/ephemeralRuntimeInputChannel.js';
import { TaskGovernanceRuntime } from './taskGovernanceRuntime.js';
import type { WorkspaceScope } from '../workspace/types.js';

async function scope(taskId: string) {
  const root = await mkdtemp(join(tmpdir(), 'sellgent-task-runtime-'));
  const sources = join(root, 'facts');
  const rules = join(root, 'rules');
  const proposals = join(root, 'proposals');
  const output = join(root, 'output');
  const control = join(root, 'control');
  await Promise.all([sources, rules, proposals, output, control].map(path => mkdir(path)));
  const canonicalRoot = await realpath(root);
  const canonicalSources = await realpath(sources);
  const canonicalRules = await realpath(rules);
  const canonicalProposals = await realpath(proposals);
  const canonicalOutput = await realpath(output);
  const canonicalControl = await realpath(control);
  return {
    root: canonicalRoot,
    sources: canonicalSources,
    scope: { taskId, root: canonicalRoot, regions: [
      { kind: 'user_source' as const, canonicalRoot: canonicalSources, materialRole: 'fact_material' as const },
      { kind: 'user_source' as const, canonicalRoot: canonicalRules, materialRole: 'user_rule_material' as const },
      { kind: 'agent_proposal' as const, canonicalRoot: canonicalProposals },
      { kind: 'output' as const, canonicalRoot: canonicalOutput },
      { kind: 'system_control' as const, canonicalRoot: canonicalControl },
    ] satisfies WorkspaceScope['regions'] },
  };
}

test('task runtime closes once, aborts children, and disposes transient values', async () => {
  const channel = new InMemoryEphemeralRuntimeInputChannel(async () => 'private-value');
  const runtime = new TaskGovernanceRuntime({ runtimeInputChannel: channel, newTaskId: () => 'task-1' });
  const ref = await channel.request({ name: 'email', purpose: 'email', sensitivity: 'personal_or_business' });
  assert.equal(runtime.close(), true);
  assert.equal(runtime.close(), false);
  assert.equal(runtime.signal.aborted, true);
  assert.equal(runtime.taskState, 'closed');
  assert.throws(() => channel.consumeOnce(ref, 'action-1'));
  assert.throws(() => runtime.workspaceStatus().kind === 'not_selected' && runtime.openWorkspace({ taskId: 'task-1', root: 'x', regions: [] }));
});

test('late refresh cannot publish after task cancellation', async () => {
  const runtime = new TaskGovernanceRuntime({ newTaskId: () => 'task-1' });
  const ws = await scope('task-1');
  runtime.openWorkspace(ws.scope);
  await writeFile(join(ws.sources, 'facts.txt'), 'facts');
  const refresh = runtime.refreshWorkspace();
  runtime.close('cancelled');
  await assert.rejects(refresh, /no longer current/);
  assert.equal(runtime.workspaceStatus().taskState, 'cancelled');
});

test('fallback needs explicit choice for empty inventory and is blocked after governed planning', async () => {
  const runtime = new TaskGovernanceRuntime({ newTaskId: () => 'task-1' });
  const ws = await scope('task-1');
  runtime.openWorkspace(ws.scope);
  await runtime.refreshWorkspace();
  assert.deepEqual(runtime.chooseExecutionMode(undefined, true), { kind: 'blocked', reasonCode: 'fallback_choice_required' });
  assert.deepEqual(runtime.chooseExecutionMode('fallback', true), { kind: 'v0_8_visible_fallback', reasonCode: 'explicit_empty_or_failed_inventory', legacyArtifacts: [] });
  await runtime.buildOrRefreshInputPlan([{
    semanticInputId: 'target', semanticName: 'Target', purpose: 'Select target',
    resolutionType: 'missing', sourceRefs: [], dependencyRefs: [], responsibleActor: 'current_user',
    status: 'unresolved', revision: 0, sensitivity: 'ordinary', anomalies: ['missing'],
  }]);
  assert.deepEqual(runtime.chooseExecutionMode('fallback', true), { kind: 'blocked', reasonCode: 'governed_state_retained' });
});

test('runtime mode honors permitted fallback and close never restores blocked legacy', async () => {
  const empty = await scope('task-empty');
  const emptyRuntime = new TaskGovernanceRuntime({ newTaskId: () => 'task-empty', log: new OperationLog(join(empty.root, 'ops.jsonl')) });
  emptyRuntime.openWorkspace(empty.scope); await emptyRuntime.refreshWorkspace(); emptyRuntime.chooseFallback();
  const permitted = emptyRuntime.createExecutionRuntime(true);
  assert.equal(permitted.mode?.(), 'legacy');
  emptyRuntime.close();
  assert.equal(permitted.mode?.(), 'legacy');

  const ws = await scope('task-retained');
  const retained = new TaskGovernanceRuntime({ newTaskId: () => 'task-retained', log: new OperationLog(join(ws.root, 'ops.jsonl')) });
  retained.openWorkspace(ws.scope); await retained.refreshWorkspace();
  await retained.buildOrRefreshInputPlan([{ semanticInputId: 'target', semanticName: 'Target', purpose: 'Target', resolutionType: 'missing', sourceRefs: [], dependencyRefs: [], responsibleActor: 'current_user', status: 'unresolved', revision: 0, sensitivity: 'ordinary', anomalies: ['missing'] }]);
  const blocked = retained.createExecutionRuntime(true);
  assert.equal(blocked.mode?.(), 'blocked');
  retained.close();
  assert.equal(blocked.mode?.(), 'blocked');
  await Promise.all([rm(empty.root, { recursive: true, force: true }), rm(ws.root, { recursive: true, force: true })]);
});

test('new human recovery cycle refreshes before decisions and cannot reuse old control state', async () => {
  const ws = await scope('task-recovery');
  await writeFile(join(ws.sources, 'facts.txt'), 'v1');
  const runtime = new TaskGovernanceRuntime({ newTaskId: () => 'task-recovery', log: new OperationLog(join(ws.root, 'ops.jsonl')) });
  runtime.openWorkspace(ws.scope); await runtime.refreshWorkspace();
  runtime.invalidateControl();
  const governed = runtime.createExecutionRuntime(true);
  assert.equal(governed.mode?.(), 'blocked');
  await writeFile(join(ws.sources, 'facts.txt'), 'v2');
  const status = await runtime.beginRecoveryCycle();
  assert.equal('controlInvalid' in status && status.controlInvalid, false);
  assert.equal(governed.mode?.(), 'governed');
  const inventory = runtime.currentInventory;
  assert.equal(inventory && 'generation' in inventory ? inventory.generation : undefined, 2);
  await rm(ws.root, { recursive: true, force: true });
});

test('explicit refresh immediately propagates stale decisions and blocks the retained action cycle', async () => {
  const ws = await scope('task-refresh-stale');
  await writeFile(join(ws.sources, 'facts.txt'), 'v1');
  await writeFile(join(ws.root, 'rules', 'rules.txt'), 'rules');
  const runtime = new TaskGovernanceRuntime({ newTaskId: () => 'task-refresh-stale' });
  runtime.openWorkspace(ws.scope);
  await runtime.refreshWorkspace();
  await runtime.buildOrRefreshInputPlan([{ semanticInputId: 'price', semanticName: 'Price', purpose: 'Choose price', resolutionType: 'decision_required', sourceRefs: [], dependencyRefs: [], responsibleActor: 'current_user', status: 'unresolved', revision: 0, sensitivity: 'ordinary', anomalies: ['decision_required'] }]);
  const decision = runtime.recordValueDecisions([{ semanticInputId: 'price', expectedRevision: 0, decision: 'supply', value: '100' }], { kind: 'current_user', actorId: 'user' })[0];
  assert.equal(decision.ok, true);
  const source = runtime.currentSourceArtifactRefs()[0]!;
  const decisionRecord = decision.ok ? decision.record : undefined;
  if (!decisionRecord) throw new Error('Decision was not created.');
  const fact = runtime.graph.appendRevision({ artifactId: 'fact-price', taskId: runtime.taskId, semanticInputId: 'price-fact', kind: 'fact', actor: { kind: 'system', actorId: 'test' }, sensitivity: 'ordinary', dependencies: [{ ...source, edgeKind: 'source_evidence' }], sourceRevisions: [], value: '100' }, 0);
  if (!fact.ok) throw new Error('Fact was not created.');
  const revised = runtime.decisions.recordExplicitUserDecision({ semanticInputId: 'price', expectedRevision: decisionRecord.revision, decision: 'replace', value: '100', dependencies: [{ artifactId: fact.record.artifactId, revision: fact.record.revision, edgeKind: 'fact_input' }], sensitivity: 'ordinary' }, { kind: 'current_user', actorId: 'user' });
  assert.equal(revised.ok, true);
  await writeFile(join(ws.sources, 'facts.txt'), 'v2');
  await runtime.refreshWorkspace();
  assert.equal(runtime.graph.current('price', 'value_decision'), undefined);
  const status = runtime.workspaceStatus();
  assert.equal('controlInvalid' in status && status.controlInvalid, true);
  assert.equal(runtime.currentInputPlan[0]?.status, 'stale');
  await rm(ws.root, { recursive: true, force: true });
});
test('generated plans publish atomically and independent decisions enforce plan CAS', async () => {
  const ws = await scope('task-1');
  await writeFile(join(ws.sources, 'brief.txt'), 'brief');
  const runtime = new TaskGovernanceRuntime({
    newTaskId: () => 'task-1',
    inputPlanGenerator: { async generate() {
      return [
        { semanticInputId: 'one', semanticName: 'One', purpose: 'First choice', resolutionType: 'decision_required', sourceRefs: [], dependencyRefs: [], responsibleActor: 'current_user', status: 'unresolved', revision: 0, sensitivity: 'ordinary', anomalies: ['decision_required'] },
        { semanticInputId: 'two', semanticName: 'Two', purpose: 'Second choice', resolutionType: 'missing', sourceRefs: [], dependencyRefs: [], responsibleActor: 'current_user', status: 'unresolved', revision: 0, sensitivity: 'ordinary', anomalies: ['missing'] },
      ];
    } },
  });
  runtime.openWorkspace(ws.scope); await runtime.refreshWorkspace();
  await runtime.buildOrRefreshInputPlan();
  const first = runtime.recordValueDecisions([{ semanticInputId: 'one', expectedRevision: 0, decision: 'supply', value: 'approved-one' }], { kind: 'current_user', actorId: 'user' })[0];
  assert.equal(first.ok, true);
  assert.deepEqual(runtime.currentInputPlan.map(entry => [entry.semanticInputId, entry.status]), [['one', 'decided'], ['two', 'unresolved']]);
  const stale = runtime.recordValueDecisions([{ semanticInputId: 'one', expectedRevision: 0, decision: 'replace', value: 'must-not-win' }], { kind: 'current_user', actorId: 'user' })[0];
  assert.deepEqual(stale, { ok: false, reason: 'revision_conflict' });
  assert.deepEqual(runtime.chooseExecutionMode('fallback', true), { kind: 'blocked', reasonCode: 'governed_state_retained' });
});

test('production runtime factory is injected, fail-closed, shares task lineage, and never replays unknown writes', async () => {
  const ws = await scope('task-1');
  await writeFile(join(ws.sources, 'facts.txt'), 'facts-v1');
  const log = new OperationLog(join(ws.root, 'operations.jsonl'));
  const runtime = new TaskGovernanceRuntime({ newTaskId: () => 'task-1', log });
  runtime.openWorkspace(ws.scope);
  await runtime.refreshWorkspace();
  const decision = runtime.recordValueDecisions([{ semanticInputId: 'value', expectedRevision: 0, decision: 'supply', value: 'approved' }], { kind: 'current_user', actorId: 'user-1' })[0];
  assert.equal(decision.ok, true);
  const decisionRecord = decision.ok ? decision.record : undefined;
  let handlerCalls = 0;
  const tool: Tool<Record<string, never>> = { name: 'write', description: 'Write', kind: 'write', baseRisk: 'medium', jsonSchema: {}, argsSchema: z.object({}), loadSubject: async () => ({ kind: 'browser', page: { origin: 'https://example.test', path: '/' }, element: { description: 'Target' } }), handler: async () => { handlerCalls++; throw new (await import('../platform/writeOutcome.js')).UnknownWriteError('outcome unknown'); } };
  const registry = new ToolRegistry(); registry.register(tool);
  const governance = runtime.createExecutionRuntime(true);
  const service = new ToolExecutionService({ registry, toolDeps: { product: { get: async () => null }, order: {} } as unknown as ToolDeps, policy: makeLenientPolicy(), thresholds: { priceDropHighPct: .5, priceDropGatePct: .7, stockChangeHighPct: .5 }, ask: async () => 'yes', log, control: { authorize: () => ({ ok: true }) }, governance });
  const base: ToolExecutionRequest = { actionId: 'action-1', runId: 'run-1', source: { kind: 'conversation', goalDigest: 'goal' }, rawInstructionDigest: 'instruction', toolCallId: 'call-1', toolName: 'write', rawArguments: {} };
  const missing = await service.execute(base);
  assert.equal(missing.status, 'unresolved'); assert.equal(handlerCalls, 0);
  const governedAction = { semanticAction: 'write', semanticTarget: 'Target', valueBindings: [{ semanticInputId: 'value', valueDecisionId: decisionRecord!.artifactId, valueDecisionRevision: decisionRecord!.revision }], expectedEffect: { kind: 'object_status_equals' as const, objectIdentity: 'target', status: 'approved' }, verification: { kind: 'object_status_equals' as const } };
  const first = await service.execute({ ...base, governedAction });
  assert.equal(first.status, 'unknown'); assert.equal(handlerCalls, 1);
  const records = await log.load();
  const intent = records.find(record => record.recordType === 'action_intent');
  assert.equal(intent?.recordType === 'action_intent' && intent.taskId, runtime.taskId);
  assert.deepEqual(intent?.recordType === 'action_intent' && intent.lineage.valueDecisionRefs, [{ artifactId: decisionRecord!.artifactId, revision: decisionRecord!.revision }]);
  assert.deepEqual(records.filter(record => record.recordType !== undefined && ['action_intent', 'action_attempt', 'verification_evidence', 'governed_terminal'].includes(record.recordType)).map(record => record.recordType), ['action_intent', 'action_attempt', 'verification_evidence', 'governed_terminal']);
  assert.equal(handlerCalls, 1, 'unknown outcome must not replay inside the service');
  await rm(ws.root, { recursive: true, force: true });
});

test('source change propagates stale before binding and causes zero writes', async () => {
  const ws = await scope('task-1');
  const sourcePath = join(ws.sources, 'facts.txt');
  await writeFile(sourcePath, 'facts-v1');
  const log = new OperationLog(join(ws.root, 'operations.jsonl'));
  const runtime = new TaskGovernanceRuntime({ newTaskId: () => 'task-1', log });
  runtime.openWorkspace(ws.scope); await runtime.refreshWorkspace();
  const governed = runtime.createExecutionRuntime(true);
  await governed.refresh({ actionId: 'seed', runId: 'seed', source: { kind: 'conversation', goalDigest: 'g' }, rawInstructionDigest: 'i', toolCallId: 'c', toolName: 'write', rawArguments: {} });
  await governed.propagateStale({ actionId: 'seed', runId: 'seed', source: { kind: 'conversation', goalDigest: 'g' }, rawInstructionDigest: 'i', toolCallId: 'c', toolName: 'write', rawArguments: {} });
  const sourceRef = runtime.currentSourceArtifactRefs()[0];
  const decision = runtime.recordValueDecisions([{ semanticInputId: 'value', expectedRevision: 0, decision: 'supply', value: 'approved', dependencies: [sourceRef] }], { kind: 'current_user', actorId: 'user-1' })[0];
  assert.equal(decision.ok, true);
  await writeFile(sourcePath, 'facts-v2');
  const refreshed = await governed.refresh({ actionId: 'a', runId: 'r', source: { kind: 'conversation', goalDigest: 'g' }, rawInstructionDigest: 'i', toolCallId: 'c', toolName: 'write', rawArguments: {} }); assert.equal(refreshed.ok, true);
  await governed.propagateStale({ actionId: 'a', runId: 'r', source: { kind: 'conversation', goalDigest: 'g' }, rawInstructionDigest: 'i', toolCallId: 'c', toolName: 'write', rawArguments: {} });
  assert.equal(runtime.graph.current('value', 'value_decision'), undefined);
  await rm(ws.root, { recursive: true, force: true });
});
test('workspace disabled and unselected retain the v0.8 path without artifacts', () => {
  const runtime = new TaskGovernanceRuntime({ newTaskId: () => 'task-1' });
  assert.deepEqual(runtime.chooseExecutionMode(undefined, false), { kind: 'v0_8', reasonCode: 'workspace_disabled' });
  assert.deepEqual(runtime.chooseExecutionMode(undefined, true), { kind: 'v0_8', reasonCode: 'workspace_not_selected' });
});
