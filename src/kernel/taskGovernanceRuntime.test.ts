import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { InMemoryEphemeralRuntimeInputChannel } from '../authoring/ephemeralRuntimeInputChannel.js';
import { TaskGovernanceRuntime } from './taskGovernanceRuntime.js';

async function scope(taskId: string) {
  const root = await mkdtemp(join(tmpdir(), 'sellgent-task-runtime-'));
  const sources = join(root, 'sources');
  const proposals = join(root, 'proposals');
  const output = join(root, 'output');
  const control = join(root, 'control');
  await Promise.all([sources, proposals, output, control].map(path => mkdir(path)));
  const canonicalRoot = await realpath(root);
  const canonicalSources = await realpath(sources);
  const canonicalProposals = await realpath(proposals);
  const canonicalOutput = await realpath(output);
  const canonicalControl = await realpath(control);
  return {
    root: canonicalRoot,
    sources: canonicalSources,
    scope: { taskId, root: canonicalRoot, regions: [
      { kind: 'user_source' as const, canonicalRoot: canonicalSources },
      { kind: 'agent_proposal' as const, canonicalRoot: canonicalProposals },
      { kind: 'output' as const, canonicalRoot: canonicalOutput },
      { kind: 'system_control' as const, canonicalRoot: canonicalControl },
    ] },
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
  runtime.buildOrRefreshInputPlan([{
    semanticInputId: 'target', semanticName: 'Target', purpose: 'Select target',
    resolutionType: 'missing', sourceRefs: [], dependencyRefs: [], responsibleActor: 'current_user',
    status: 'unresolved', revision: 0, sensitivity: 'ordinary', anomalies: ['missing'],
  }]);
  assert.deepEqual(runtime.chooseExecutionMode('fallback', true), { kind: 'blocked', reasonCode: 'governed_state_retained' });
});

test('workspace disabled and unselected retain the v0.8 path without artifacts', () => {
  const runtime = new TaskGovernanceRuntime({ newTaskId: () => 'task-1' });
  assert.deepEqual(runtime.chooseExecutionMode(undefined, false), { kind: 'v0_8', reasonCode: 'workspace_disabled' });
  assert.deepEqual(runtime.chooseExecutionMode(undefined, true), { kind: 'v0_8', reasonCode: 'workspace_not_selected' });
});
