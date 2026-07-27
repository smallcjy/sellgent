import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GovernedActionBinder, GovernedActionBindingError, type GovernedActionContext, type GovernedSemanticActionInput } from './actionBinder.js';
import { GovernanceGraph } from './graph.js';
import { ValueDecisionService } from './valueDecisionService.js';
import { InMemoryEphemeralRuntimeInputChannel } from '../authoring/ephemeralRuntimeInputChannel.js';
import type { ArtifactRecord } from './artifacts.js';

const context: GovernedActionContext = { taskId: 'task-1', actionId: 'action-1', runId: 'run-1', workspaceInventoryGeneration: 4, sourceRefreshId: 'refresh-1', browserSessionId: 'browser-1', browserGeneration: 2 };

function decision(graph: GovernanceGraph, semanticInputId = 'new_price', value: unknown = '42') {
  const result = new ValueDecisionService(graph, 'task-1').recordExplicitUserDecision({ semanticInputId, expectedRevision: 0, decision: 'supply', value }, { kind: 'current_user', actorId: 'user-1' });
  assert.equal(result.ok, true);
  return result.record;
}
function input(record: ArtifactRecord): GovernedSemanticActionInput {
  const ref = { semanticInputId: record.semanticInputId, valueDecisionId: record.artifactId, valueDecisionRevision: record.revision };
  return { semanticAction: 'update listing price', semanticTarget: 'selected listing price', valueBindings: [ref], expectedEffect: { kind: 'field_value_equals', semanticTarget: 'selected listing price', expectedValueRef: ref }, verification: { kind: 'field_value_equals' } };
}
function binder(graph = new GovernanceGraph(), channel?: InMemoryEphemeralRuntimeInputChannel) { return new GovernedActionBinder({ graph, ...(channel ? { runtimeInputChannel: channel } : {}) }); }
function binding() { const graph = new GovernanceGraph(); const record = decision(graph); return { graph, record, input: input(record), binder: binder(graph) }; }

for (const [name, change] of [
  ['task', (v: GovernedActionContext) => ({ ...v, taskId: 'task-2' })],
  ['action', (v: GovernedActionContext) => ({ ...v, actionId: 'action-2' })],
  ['run', (v: GovernedActionContext) => ({ ...v, runId: 'run-2' })],
  ['inventory generation', (v: GovernedActionContext) => ({ ...v, workspaceInventoryGeneration: 5 })],
  ['refresh', (v: GovernedActionContext) => ({ ...v, sourceRefreshId: 'refresh-2' })],
  ['browser session', (v: GovernedActionContext) => ({ ...v, browserSessionId: 'browser-2' })],
  ['browser generation', (v: GovernedActionContext) => ({ ...v, browserGeneration: 3 })],
] as const) {
  test(`revalidation fails closed on ${name} digest drift`, () => {
    const fixture = binding();
    const bound = fixture.binder.bindAction(fixture.input, context);
    assert.throws(() => fixture.binder.revalidateExact(bound, change(context)), (error: unknown) => error instanceof GovernedActionBindingError && error.code === 'stale');
  });
}

test('digest binds semantic target, expected effect, verification, decision actor, and decision revision', () => {
  const fixture = binding();
  const first = fixture.binder.bindAction(fixture.input, context);
  const changedTarget = fixture.binder.bindAction({ ...fixture.input, semanticTarget: 'other listing price' }, context);
  const changedEffect = fixture.binder.bindAction({ ...fixture.input, expectedEffect: { kind: 'element_state_equals', semanticTarget: 'save control', state: 'enabled' }, verification: { kind: 'element_state_equals' } }, context);
  assert.notEqual(first.bindingDigest, changedTarget.bindingDigest);
  assert.notEqual(first.bindingDigest, changedEffect.bindingDigest);
  assert.match(first.bindingDigest, /^[a-f0-9]{64}$/);
});

test('rejects stale, cross-task, and wrong-actor decisions', () => {
  const graph = new GovernanceGraph(); const record = decision(graph); const service = new ValueDecisionService(graph, 'task-1');
  const next = service.recordExplicitUserDecision({ semanticInputId: record.semanticInputId, expectedRevision: 1, decision: 'replace', value: '43' }, { kind: 'current_user', actorId: 'user-1' });
  assert.equal(next.ok, true);
  assert.throws(() => binder(graph).bindAction(input(record), context), /current decision|no longer current/);
  const otherGraph = new GovernanceGraph(); const other = new ValueDecisionService(otherGraph, 'task-2').recordExplicitUserDecision({ semanticInputId: 'new_price', expectedRevision: 0, decision: 'supply', value: '42' }, { kind: 'current_user', actorId: 'user-1' });
  assert.equal(other.ok, true);
  assert.throws(() => binder(otherGraph).bindAction(input(other.record), context), /current decision of this task/);
  const wrongActor = { ...record, actor: { kind: 'agent' as const, actorId: 'agent-1' } };
  const fakeGraph = { get: () => wrongActor, current: () => wrongActor } as unknown as GovernanceGraph;
  assert.throws(() => binder(fakeGraph).bindAction(input(record), context), /current decision of this task/);
});

test('rejects model-visible browser commands, authority material, direct values, and malformed schemas', () => {
  const fixture = binding();
  const cases: unknown[] = [
    { ...fixture.input, selector: '#save' },
    { ...fixture.input, semanticTarget: 'button at coordinates 3,4' },
    { ...fixture.input, authorityToken: 'permit' },
    { ...fixture.input, expectedEffect: { ...fixture.input.expectedEffect, raw_value: '42' } },
    { ...fixture.input, verification: { kind: 'field_value_equals', cdp: 'Runtime.evaluate' } },
    { ...fixture.input, valueBindings: [] },
  ];
  for (const candidate of cases) assert.throws(() => fixture.binder.bindAction(candidate as GovernedSemanticActionInput, context), GovernedActionBindingError);
});

test('ordinary values stay handler-local and sensitive values are one-shot, safe, and disposed after errors', async () => {
  const graph = new GovernanceGraph(); const ordinary = decision(graph, 'new_price', '42');
  const ordinaryBinding = binder(graph).bindAction(input(ordinary), context);
  assert.doesNotMatch(JSON.stringify(ordinaryBinding.safeRecord), /42/);
  assert.equal(await ordinaryBinding.withHandlerValues(values => values.get('new_price')), '42');

  const channel = new InMemoryEphemeralRuntimeInputChannel(async () => 'private@example.test');
  const ref = await channel.request({ name: 'contact_email', purpose: 'provide contact email', sensitivity: 'personal_or_business' });
  const sensitiveGraph = new GovernanceGraph();
  const sensitive = new ValueDecisionService(sensitiveGraph, 'task-1').recordExplicitUserDecision({ semanticInputId: 'contact_email', expectedRevision: 0, decision: 'supply', sensitivity: 'personal', transientValueRef: ref.opaqueId }, { kind: 'current_user', actorId: 'user-1' });
  assert.equal(sensitive.ok, true);
  const bound = binder(sensitiveGraph, channel).bindAction(input(sensitive.record), context);
  assert.doesNotMatch(JSON.stringify(bound.safeRecord), /private@example\.test/);
  await assert.rejects(() => bound.withHandlerValues(() => { throw new Error('handler failed'); }), /handler failed/);
  assert.throws(() => channel.consumeOnce(ref, context.actionId), /unavailable/);
  await assert.rejects(() => bound.withHandlerValues(() => 'nope'), /unavailable/);
});

test('sensitive value survives exact post-confirmation revalidation once and is then consumed', async () => {
  const channel = new InMemoryEphemeralRuntimeInputChannel(async () => 'one-shot-private');
  const ref = await channel.request({ name: 'contact_email', purpose: 'email', sensitivity: 'personal_or_business' });
  const graph = new GovernanceGraph();
  const recorded = new ValueDecisionService(graph, 'task-1').recordExplicitUserDecision({ semanticInputId: 'contact_email', expectedRevision: 0, decision: 'supply', sensitivity: 'personal', transientValueRef: ref.opaqueId }, { kind: 'current_user', actorId: 'user-1' });
  assert.equal(recorded.ok, true);
  const actionBinder = binder(graph, channel);
  const bound = actionBinder.bindAction(input(recorded.record), context);
  const revalidated = actionBinder.revalidateExact(bound, context);
  assert.equal(revalidated, bound);
  assert.equal(await revalidated.withHandlerValues(values => values.get('contact_email')), 'one-shot-private');
  await assert.rejects(() => revalidated.withHandlerValues(() => 'replay'), /unavailable/);
  assert.doesNotMatch(JSON.stringify(revalidated.safeRecord), /one-shot-private/);
});

test('fails closed when sensitive transient channels are absent or already disposed', async () => {
  const graph = new GovernanceGraph();
  const sensitive = new ValueDecisionService(graph, 'task-1').recordExplicitUserDecision({ semanticInputId: 'contact_email', expectedRevision: 0, decision: 'supply', sensitivity: 'personal', transientValueRef: 'opaque-ref' }, { kind: 'current_user', actorId: 'user-1' });
  assert.equal(sensitive.ok, true);
  assert.throws(() => binder(graph).bindAction(input(sensitive.record), context), (error: unknown) => error instanceof GovernedActionBindingError && error.code === 'sensitive_value_unavailable');
  const channel = new InMemoryEphemeralRuntimeInputChannel(async () => 'private');
  const ref = await channel.request({ name: 'contact_email', purpose: 'email', sensitivity: 'personal_or_business' });
  const disposedGraph = new GovernanceGraph();
  const disposed = new ValueDecisionService(disposedGraph, 'task-1').recordExplicitUserDecision({ semanticInputId: 'contact_email', expectedRevision: 0, decision: 'supply', sensitivity: 'personal', transientValueRef: ref.opaqueId }, { kind: 'current_user', actorId: 'user-1' });
  assert.equal(disposed.ok, true); channel.dispose(ref);
  const bound = binder(disposedGraph, channel).bindAction(input(disposed.record), context);
  await assert.rejects(() => bound.withHandlerValues(() => 'never'), (error: unknown) => error instanceof GovernedActionBindingError && error.code === 'sensitive_value_unavailable');
});
