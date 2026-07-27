import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { refreshInventory } from './inventory.js';
import { authorizePath } from './scope.js';
import { createSourceSnapshot } from './sourceSnapshot.js';
import type { WorkspaceScope } from './types.js';

async function workspace(): Promise<{ root: string; user: string; rules: string; proposal: string; output: string; control: string; scope: WorkspaceScope }> {
  const root = await mkdtemp(join(tmpdir(), 'sellgent-workspace-'));
  const user = join(root, 'facts');
  const rules = join(root, 'rules');
  const proposal = join(root, 'proposals');
  const output = join(root, 'output');
  const control = join(root, 'control');
  await Promise.all([user, rules, proposal, output, control].map(path => mkdir(path)));
  const canonicalRoot = await realpath(root);
  const [canonicalUser, canonicalRules, canonicalProposal, canonicalOutput, canonicalControl] = await Promise.all([user, rules, proposal, output, control].map(path => realpath(path)));
  return {
    root: canonicalRoot, user: canonicalUser, rules: canonicalRules, proposal: canonicalProposal, output: canonicalOutput, control: canonicalControl,
    scope: {
      taskId: 'task-1', root: canonicalRoot,
      regions: [
        { kind: 'user_source', canonicalRoot: canonicalUser, materialRole: 'fact_material' },
        { kind: 'user_source', canonicalRoot: canonicalRules, materialRole: 'user_rule_material' },
        { kind: 'agent_proposal', canonicalRoot: canonicalProposal },
        { kind: 'output', canonicalRoot: canonicalOutput },
        { kind: 'system_control', canonicalRoot: canonicalControl },
      ],
    },
  };
}

test('authorizePath enforces regions and actor-specific write policy', async () => {
  const ws = await workspace();
  const source = join(ws.user, 'facts.txt');
  const proposal = join(ws.proposal, 'draft.txt');
  const control = join(ws.control, 'inventory.json');
  await writeFile(source, 'facts');

  assert.equal((await authorizePath(ws.scope, source, { kind: 'read', actor: 'agent' })).allowed, true);
  assert.deepEqual(await authorizePath(ws.scope, source, { kind: 'write', actor: 'kernel' }), { allowed: false, reasonCode: 'user_source_read_only' });
  assert.equal((await authorizePath(ws.scope, proposal, { kind: 'write', actor: 'agent' })).allowed, true);
  assert.deepEqual(await authorizePath(ws.scope, control, { kind: 'write', actor: 'agent' }), { allowed: false, reasonCode: 'kernel_only' });
  assert.deepEqual(await authorizePath(ws.scope, join(ws.root, '..', 'escape.txt'), { kind: 'read', actor: 'kernel' }), { allowed: false, reasonCode: 'outside_workspace' });
});

test('authorizePath fails closed for symlink escapes when supported', async t => {
  const ws = await workspace();
  const outside = await mkdtemp(join(tmpdir(), 'sellgent-outside-'));
  const target = join(outside, 'secret.txt');
  const link = join(ws.user, 'escape.txt');
  await writeFile(target, 'not a workspace source');
  try {
    await symlink(target, link, 'file');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return t.skip('Symlink creation is unavailable');
    throw error;
  }
  assert.deepEqual(await authorizePath(ws.scope, link, { kind: 'read', actor: 'kernel' }), { allowed: false, reasonCode: 'outside_workspace' });
});

test('source snapshots use content/state SHA-256 identity rather than mtime', async () => {
  const ws = await workspace();
  const source = join(ws.user, 'facts.txt');
  await writeFile(source, 'version one');
  const first = await createSourceSnapshot(ws.scope, source);
  await utimes(source, new Date(0), new Date(0));
  const sameContent = await createSourceSnapshot(ws.scope, source);
  await writeFile(source, 'version two');
  const changed = await createSourceSnapshot(ws.scope, source);

  assert.equal(first.sourceId, sameContent.sourceId);
  assert.equal(first.revision, sameContent.revision);
  assert.notEqual(first.contentHash, changed.contentHash);
  assert.notEqual(first.revision, changed.revision);
});

test('refreshInventory requires one readable source in every explicitly mapped material region', async () => {
  const ws = await workspace();
  assert.deepEqual(await refreshInventory(ws.scope), { status: 'unreadable', reasonCode: 'material_region_unreadable:fact_material' });
  await writeFile(join(ws.user, 'facts.txt'), 'fact');
  assert.deepEqual(await refreshInventory(ws.scope), { status: 'unreadable', reasonCode: 'material_region_unreadable:user_rule_material' });
  await writeFile(join(ws.rules, 'rules.txt'), 'rule');
  assert.equal((await refreshInventory(ws.scope)).status, 'ready');
});

test('refreshInventory distinguishes ready and failed scans', async () => {
  const ws = await workspace();
  await Promise.all([writeFile(join(ws.user, 'a.txt'), 'one'), writeFile(join(ws.rules, 'rules.txt'), 'rule')]);
  await mkdir(join(ws.user, 'nested'));
  await writeFile(join(ws.user, 'nested', 'b.txt'), 'two');
  const ready = await refreshInventory(ws.scope);
  assert.equal(ready.status, 'ready');
  if (ready.status !== 'ready') throw new Error('Expected ready inventory');
  assert.equal(ready.generation, 1);
  assert.equal(ready.sources.length, 3);
  assert.notEqual(ready.sources[0].sourceId, ready.sources[1].sourceId);

  const broken: WorkspaceScope = { ...ws.scope, regions: [] };
  assert.deepEqual(await refreshInventory(broken, ready), { status: 'failed', reasonCode: 'material_categories_incomplete' });
});

test('refreshInventory requires two explicitly mapped material categories and never classifies filenames', async () => {
  const ws = await workspace();
  const unmapped: WorkspaceScope = { ...ws.scope, regions: ws.scope.regions.filter(region => region.kind !== 'user_source' || region.materialRole === 'fact_material') };
  assert.deepEqual(await refreshInventory(unmapped), { status: 'failed', reasonCode: 'material_categories_incomplete' });
  await Promise.all([writeFile(join(ws.user, 'rules-and-policy.txt'), 'a filename cannot create source authority'), writeFile(join(ws.rules, 'rule.txt'), 'explicitly mapped rule source')]);
  const result = await refreshInventory(ws.scope);
  assert.equal(result.status, 'ready');
  if (result.status === 'ready') assert.equal(result.sources[0]?.materialRole, 'fact_material');
});
test('refreshInventory refuses a source-region symlink that escapes the workspace', async t => {
  const ws = await workspace();
  const outside = await mkdtemp(join(tmpdir(), 'sellgent-outside-'));
  const escapedDirectory = join(ws.user, 'escaped');
  await writeFile(join(outside, 'data.txt'), 'outside');
  try {
    await symlink(outside, escapedDirectory, 'junction');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return t.skip('Symlink creation is unavailable');
    throw error;
  }
  assert.deepEqual(await refreshInventory(ws.scope), { status: 'failed', reasonCode: 'source_scan_failed' });
});
