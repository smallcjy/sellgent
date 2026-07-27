import { validateGovernedArtifact } from '../workspace/artifactValidator.js';
import {
  ArtifactGraphError,
  artifactRefKey,
  freezeArtifact,
  toArtifactRef,
  type AppendArtifactCommand,
  type ArtifactKind,
  type AuthorityDependencyEdgeKind,
  type ArtifactRecord,
  type ArtifactRef,
  type ArtifactStatus,
} from './artifacts.js';

export type AppendRevisionResult =
  | { readonly ok: true; readonly record: ArtifactRecord }
  | { readonly ok: false; readonly reasonCode: 'revision_conflict'; readonly actualRevision: number };

function currentKey(semanticInputId: string, kind: ArtifactKind): string {
  return `${semanticInputId}\0${kind}`;
}

const allowedAuthorityEdges: Record<ArtifactKind, ReadonlySet<AuthorityDependencyEdgeKind>> = {
  source: new Set(),
  fact: new Set(['source_evidence']),
  derived_value: new Set(['fact_input', 'derivation_input']),
  proposal: new Set(['source_evidence', 'fact_input', 'derivation_input', 'proposal_basis']),
  value_decision: new Set(['source_evidence', 'fact_input', 'derivation_input', 'proposal_basis', 'decision_basis']),
};

/** In-memory, append-only authority graph for one task. */
export class GovernanceGraph {
  private readonly records = new Map<string, ArtifactRecord>();
  private readonly currentRefs = new Map<string, ArtifactRef>();
  private readonly reverseDependencies = new Map<string, Set<string>>();

  appendRevision(command: AppendArtifactCommand, expectedRevision: number): AppendRevisionResult {
    try { validateGovernedArtifact(command); }
    catch (error) { throw new ArtifactGraphError('invalid_artifact', error instanceof Error ? error.message : 'Governed artifact validation failed'); }
    const key = currentKey(command.semanticInputId, command.kind);
    const current = this.currentRefs.get(key);
    const actualRevision = current?.revision ?? 0;
    if (actualRevision !== expectedRevision) return { ok: false, reasonCode: 'revision_conflict', actualRevision };

    this.validateCommand(command, current);
    const record = freezeArtifact({
      artifactId: command.artifactId,
      taskId: command.taskId,
      semanticInputId: command.semanticInputId,
      kind: command.kind,
      revision: actualRevision + 1,
      status: 'current',
      actor: command.actor,
      dependencies: command.dependencies ?? [],
      sourceRevisions: command.sourceRevisions ?? [],
      sensitivity: command.sensitivity,
      ...(command.sensitivity === 'ordinary' && command.value !== undefined ? { value: command.value } : {}),
      ...(command.transientValueRef !== undefined ? { transientValueRef: command.transientValueRef } : {}),
      ...(command.sensitivity === 'ordinary' && command.valueDigest !== undefined ? { valueDigest: command.valueDigest } : {}),
      ...(current ? { supersedes: current } : {}),
    });
    const recordKey = artifactRefKey(toArtifactRef(record));
    this.records.set(recordKey, record);
    if (current) this.replaceStatus(current, 'superseded');
    this.currentRefs.set(key, toArtifactRef(record));
    for (const dependency of record.dependencies) this.addReverseDependency(dependency, toArtifactRef(record));
    return { ok: true, record };
  }

  get(ref: ArtifactRef): ArtifactRecord | undefined {
    return this.records.get(artifactRefKey(ref));
  }

  current(semanticInputId: string, kind: ArtifactKind): ArtifactRecord | undefined {
    const ref = this.currentRefs.get(currentKey(semanticInputId, kind));
    return ref && this.get(ref);
  }

  reverseDependents(ref: ArtifactRef): readonly ArtifactRef[] {
    return [...(this.reverseDependencies.get(artifactRefKey(ref)) ?? [])]
      .map(key => this.records.get(key))
      .filter((record): record is ArtifactRecord => record !== undefined)
      .map(toArtifactRef);
  }

  /** Appends a status revision; it never mutates historical record contents. */
  appendStatusRevision(ref: ArtifactRef, status: Exclude<ArtifactStatus, 'current'>): ArtifactRecord | undefined {
    const previous = this.get(ref);
    if (!previous) return undefined;
    const key = currentKey(previous.semanticInputId, previous.kind);
    const current = this.currentRefs.get(key);
    if (!current || artifactRefKey(current) !== artifactRefKey(ref)) return undefined;
    const record = freezeArtifact({ ...previous, revision: previous.revision + 1, status, supersedes: ref });
    this.records.set(artifactRefKey(toArtifactRef(record)), record);
    this.currentRefs.delete(key);
    return record;
  }

  private validateCommand(command: AppendArtifactCommand, current?: ArtifactRef): void {
    if (!command.artifactId || !command.taskId || !command.semanticInputId || !command.actor.actorId) {
      throw new ArtifactGraphError('invalid_artifact', 'Artifact identifiers and actor are required');
    }
    if (command.kind === 'value_decision' && command.actor.kind !== 'current_user') {
      throw new ArtifactGraphError('authority_violation', 'Only the current user can create a value decision');
    }
    if (command.kind === 'proposal' && command.actor.kind !== 'agent') {
      throw new ArtifactGraphError('authority_violation', 'Only an agent can create a proposal');
    }
    if (command.sensitivity !== 'ordinary' && (command.value !== undefined || command.valueDigest !== undefined)) {
      throw new ArtifactGraphError('sensitive_value_forbidden', 'Sensitive artifacts cannot persist values or digests');
    }
    if (command.sensitivity !== 'prohibited' && command.sensitivity !== 'ordinary' && !command.transientValueRef) {
      throw new ArtifactGraphError('sensitive_value_forbidden', 'Sensitive artifacts require an opaque transient value reference');
    }
    if (command.sensitivity === 'prohibited' && (command.value !== undefined || command.valueDigest !== undefined || command.transientValueRef !== undefined)) {
      throw new ArtifactGraphError('sensitive_value_forbidden', 'Prohibited artifacts cannot retain a value reference');
    }
    if ((command.kind === 'fact' || command.kind === 'derived_value') && (!command.dependencies || command.dependencies.length === 0)) {
      throw new ArtifactGraphError('invalid_dependency', `${command.kind} requires a dependency`);
    }
    for (const dependency of command.dependencies ?? []) {
      const upstream = this.get(dependency);
      if (!upstream || upstream.taskId !== command.taskId) {
        throw new ArtifactGraphError('invalid_dependency', 'Dependencies must reference an existing artifact in the same task');
      }
      if (!dependency.edgeKind || !allowedAuthorityEdges[command.kind].has(dependency.edgeKind)) {
        throw new ArtifactGraphError('invalid_dependency', 'Dependency edge kind is not authorized for this artifact kind');
      }
      if (dependency.edgeKind === 'source_evidence' && upstream.kind !== 'source') throw new ArtifactGraphError('invalid_dependency', 'Source evidence edges must reference source artifacts');
      if (dependency.edgeKind === 'fact_input' && upstream.kind !== 'fact') throw new ArtifactGraphError('invalid_dependency', 'Fact input edges must reference fact artifacts');
      if (dependency.edgeKind === 'derivation_input' && upstream.kind !== 'derived_value') throw new ArtifactGraphError('invalid_dependency', 'Derivation input edges must reference derived artifacts');
      if (dependency.edgeKind === 'proposal_basis' && upstream.kind !== 'proposal') throw new ArtifactGraphError('invalid_dependency', 'Proposal basis edges must reference proposals');
      if (this.dependsOnArtifactId(dependency, command.artifactId)) {
        throw new ArtifactGraphError('dependency_cycle', 'Artifact dependency would form a cycle');
      }
    }
  }

  private dependsOnArtifactId(start: ArtifactRef, targetArtifactId: string): boolean {
    const queue = [start];
    const seen = new Set<string>();
    while (queue.length > 0) {
      const candidate = queue.shift()!;
      const key = artifactRefKey(candidate);
      if (candidate.artifactId === targetArtifactId) return true;
      if (seen.has(key)) continue;
      seen.add(key);
      const record = this.get(candidate);
      if (record) queue.push(...record.dependencies);
    }
    return false;
  }

  private replaceStatus(ref: ArtifactRef, status: ArtifactStatus): void {
    const record = this.get(ref);
    if (!record || record.status === status) return;
    this.records.set(artifactRefKey(ref), freezeArtifact({ ...record, status }));
  }

  private addReverseDependency(upstream: ArtifactRef, dependent: ArtifactRef): void {
    const key = artifactRefKey(upstream);
    const dependents = this.reverseDependencies.get(key) ?? new Set<string>();
    dependents.add(artifactRefKey(dependent));
    this.reverseDependencies.set(key, dependents);
  }
}
