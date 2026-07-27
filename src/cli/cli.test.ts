import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatToolArgs, Cli } from './cli.js';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskGovernanceRuntime } from '../kernel/taskGovernanceRuntime.js';

test('CLI tool labels redact unknown and credential-shaped arguments', () => {
  assert.equal(formatToolArgs({ token: 'sentinel-token', nested: { password: 'sentinel-password' } }), '<REDACTED ARGS>');
  assert.equal(formatToolArgs({ fill_value: 'sentinel-fill-value' }), '<REDACTED ARGS>');
  assert.doesNotMatch(formatToolArgs({ unknown: 'sentinel-unknown' }), /sentinel-unknown/);
  assert.equal(formatToolArgs({ unknown: 'sentinel-unknown' }), '<REDACTED ARGS>');
});

test('CLI workspace flow accepts arbitrary explicit material roots without creating fixed directories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sellgent-cli-root-'));
  const facts = join(root, 'customer-brief');
  const rules = join(root, 'operator-policy');
  await Promise.all([mkdir(facts), mkdir(rules)]);
  await writeFile(join(facts, 'brief.txt'), 'ordinary task material');
  const runtime = new TaskGovernanceRuntime({
    newTaskId: () => 'task-cli',
    inputPlanGenerator: { async generate(context) {
      const source = context.sources[0];
      return [{ semanticInputId: 'target', semanticName: 'Target', purpose: 'Choose the target', resolutionType: 'decision_required', sourceRefs: source ? [source] : [], dependencyRefs: [], responsibleActor: 'current_user', status: 'unresolved', revision: 0, sensitivity: 'ordinary', anomalies: ['decision_required'] }];
    } },
  });
  const kernel = {
    taskId: () => runtime.taskId,
    openWorkspace: runtime.openWorkspace.bind(runtime),
    workspaceStatus: runtime.workspaceStatus.bind(runtime),
    currentWorkspaceInventory: () => runtime.currentInventory,
    currentInputPlan: () => runtime.currentInputPlan,
    refreshWorkspace: runtime.refreshWorkspace.bind(runtime),
    buildOrRefreshInputPlan: runtime.buildOrRefreshInputPlan.bind(runtime),
    recordValueDecisions: runtime.recordValueDecisions.bind(runtime),
    chooseWorkspaceFallback: runtime.chooseFallback.bind(runtime),
    closeTask: () => ({ abandoned: runtime.hasUnresolvedOrPendingState, closed: runtime.close() }),
  };
  const cli = new Cli();
  await cli.dispatchWorkspace(kernel as never, `workspace use ${root} fact_material=${facts} user_rule_material=${rules}`);
  await cli.dispatchWorkspace(kernel as never, 'workspace refresh');
  assert.equal(runtime.currentInventory && runtime.currentInventory.status, 'unreadable');
  await writeFile(join(rules, 'rules.txt'), 'ordinary task rules');
  await cli.dispatchWorkspace(kernel as never, 'workspace refresh');
  assert.equal(runtime.currentInventory?.status, 'ready', 'identical role paths must not replace the active workspace scope');
  assert.equal(runtime.currentInventory?.status, 'ready');
  assert.equal(runtime.currentInputPlan.length, 1);
  await cli.dispatchWorkspace(kernel as never, 'workspace decide target 0 approved');
  assert.equal(runtime.currentInputPlan[0].status, 'decided');
  await cli.dispatchWorkspace(kernel as never, 'workspace close');
  assert.equal(runtime.taskState, 'closed');
});
