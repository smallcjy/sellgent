import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ArtifactGraphError, toArtifactRef, type AppendArtifactCommand } from './artifacts.js';
import { GovernanceGraph } from './graph.js';
import { propagateStale } from './stalePropagation.js';

function command(overrides: Partial<AppendArtifactCommand> = {}): AppendArtifactCommand {
  return {
    artifactId: `artifact-${overrides.semanticInputId ?? 'input'}`,
    taskId: 'task-1',
    semanticInputId: 'input',
    kind: 'source',
    actor: { kind: 'system', actorId: 'inventory' },
    sensitivity: 'ordinary',
    ...overrides,
  };
}

function append(graph: GovernanceGraph, overrides: Partial<AppendArtifactCommand> = {}, expectedRevision = 0) {
  const result = graph.appendRevision(command(overrides), expectedRevision);
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error('Expected an appended artifact');
  return result.record;
}

function edge(record: ReturnType<typeof append>, edgeKind: NonNullable<ReturnType<typeof toArtifactRef>['edgeKind']>) {
  return { ...toArtifactRef(record), edgeKind };
}

test('production artifact persistence validates executable artifact shapes before append', () => {
  const graph = new GovernanceGraph();
  assert.throws(
    () => graph.appendRevision(command({ value: { workflow: ['write'] } }), 0),
    (error: unknown) => error instanceof ArtifactGraphError && error.code === 'invalid_artifact',
  );
  assert.equal(graph.current('input', 'source'), undefined);
});
test('appendRevision applies CAS and retains immutable history', () => {
  const graph = new GovernanceGraph();
  const first = append(graph, { value: 'one' });
  const conflict = graph.appendRevision(command({ value: 'two' }), 0);
  assert.deepEqual(conflict, { ok: false, reasonCode: 'revision_conflict', actualRevision: 1 });

  const second = append(graph, { value: 'two' }, 1);
  assert.equal(first.status, 'current');
  assert.equal(first.value, 'one');
  assert.equal(graph.current('input', 'source')?.revision, 2);
  assert.equal(graph.get(toArtifactRef(first))?.value, 'one');
  assert.equal(Object.isFrozen(second), true);
  assert.equal(Object.isFrozen(second.dependencies), true);
});

test('rejects invalid references, dependency cycles, and unauthorized decisions', () => {
  const graph = new GovernanceGraph();
  assert.throws(
    () => graph.appendRevision(command({ kind: 'fact', dependencies: [{ artifactId: 'missing', revision: 1 }] }), 0),
    (error: unknown) => error instanceof ArtifactGraphError && error.code === 'invalid_dependency',
  );
  assert.throws(
    () => graph.appendRevision(command({ kind: 'value_decision', actor: { kind: 'agent', actorId: 'agent-1' } }), 0),
    (error: unknown) => error instanceof ArtifactGraphError && error.code === 'authority_violation',
  );

  const source = append(graph, { artifactId: 'source-1', semanticInputId: 'source', value: 'source' });
  const fact = append(graph, {
    artifactId: 'fact-1', semanticInputId: 'fact', kind: 'fact', dependencies: [edge(source, 'source_evidence')], value: 'fact',
  });
  assert.throws(
    () => graph.appendRevision(command({ artifactId: 'source-1', semanticInputId: 'source', dependencies: [edge(fact, 'fact_input')] }), 1),
    (error: unknown) => error instanceof ArtifactGraphError && error.code === 'invalid_dependency',
  );
});

test('proposal remains distinct from a current-user value decision', () => {
  const graph = new GovernanceGraph();
  const source = append(graph, { artifactId: 'source-1', semanticInputId: 'source', value: 'source' });
  const proposal = append(graph, {
    artifactId: 'proposal-1', semanticInputId: 'price', kind: 'proposal', actor: { kind: 'agent', actorId: 'agent-1' },
    dependencies: [edge(source, 'source_evidence')], value: 12,
  });
  assert.equal(graph.current('price', 'proposal')?.artifactId, proposal.artifactId);
  assert.equal(graph.current('price', 'value_decision'), undefined);

  const decision = append(graph, {
    artifactId: 'decision-1', semanticInputId: 'price', kind: 'value_decision', actor: { kind: 'current_user', actorId: 'user-1' },
    dependencies: [edge(proposal, 'proposal_basis')], value: 12,
  });
  assert.equal(graph.current('price', 'value_decision')?.artifactId, decision.artifactId);
});

test('propagateStale invalidates chains and branches without touching unrelated artifacts', () => {
  const graph = new GovernanceGraph();
  const source = append(graph, { artifactId: 'source-1', semanticInputId: 'source', value: 'source' });
  const fact = append(graph, { artifactId: 'fact-1', semanticInputId: 'fact', kind: 'fact', dependencies: [edge(source, 'source_evidence')], value: 'fact' });
  const proposal = append(graph, { artifactId: 'proposal-1', semanticInputId: 'proposal', kind: 'proposal', actor: { kind: 'agent', actorId: 'agent-1' }, dependencies: [edge(fact, 'fact_input')], value: 'candidate' });
  const decision = append(graph, { artifactId: 'decision-1', semanticInputId: 'decision', kind: 'value_decision', actor: { kind: 'current_user', actorId: 'user-1' }, dependencies: [edge(fact, 'fact_input'), edge(proposal, 'proposal_basis')], value: 'accepted' });
  const unrelated = append(graph, { artifactId: 'source-2', semanticInputId: 'unrelated', value: 'unrelated' });

  const result = propagateStale(graph, [toArtifactRef(source)]);
  assert.deepEqual(result.stale.map(ref => ref.artifactId).sort(), ['decision-1', 'fact-1', 'proposal-1']);
  assert.equal(graph.current('fact', 'fact'), undefined);
  assert.equal(graph.current('proposal', 'proposal'), undefined);
  assert.equal(graph.current('decision', 'value_decision'), undefined);
  assert.equal(graph.current('unrelated', 'source')?.artifactId, unrelated.artifactId);
  const staleFact = result.stale.find(ref => ref.artifactId === 'fact-1');
  assert.ok(staleFact);
  assert.equal(graph.get(staleFact)?.status, 'stale');
});

test('source revision changes stale only dependents of the prior source revision', () => {
  const graph = new GovernanceGraph();
  const source = append(graph, { artifactId: 'source-1', semanticInputId: 'source', value: 'one' });
  const fact = append(graph, { artifactId: 'fact-1', semanticInputId: 'fact', kind: 'fact', dependencies: [edge(source, 'source_evidence')], value: 'one' });
  const replacement = append(graph, { artifactId: 'source-1', semanticInputId: 'source', value: 'two' }, 1);

  const stale = propagateStale(graph, [toArtifactRef(source)]).stale.find(ref => ref.artifactId === 'fact-1');
  assert.ok(stale);
  assert.equal(graph.get(stale)?.status, 'stale');
  assert.equal(graph.current('source', 'source')?.revision, replacement.revision);
});
