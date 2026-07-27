import { randomUUID } from 'node:crypto';
import type { ArtifactRecord, ArtifactRef, ArtifactSensitivity } from './artifacts.js';
import { GovernanceGraph } from './graph.js';

export interface ExplicitValueDecision {
  readonly semanticInputId: string;
  readonly expectedRevision: number;
  readonly decision: 'accept' | 'replace' | 'supply' | 'reject';
  readonly value?: unknown;
  readonly dependencies?: readonly ArtifactRef[];
  readonly sensitivity?: ArtifactSensitivity;
  readonly transientValueRef?: string;
}

export type ValueDecisionResult =
  | { readonly ok: true; readonly record: ArtifactRecord }
  | { readonly ok: false; readonly reason: 'revision_conflict' | 'rejected' };

/** The sole service authorized to append current-user Value Decisions. */
export class ValueDecisionService {
  constructor(private readonly graph: GovernanceGraph, private readonly taskId: string) {}

  recordExplicitUserDecision(input: ExplicitValueDecision, actor: { kind: 'current_user'; actorId: string }): ValueDecisionResult {
    if (actor.kind !== 'current_user') throw new Error('Only the current user can create a Value Decision.');
    if (input.decision === 'reject') return { ok: false, reason: 'rejected' };
    const sensitivity = input.sensitivity ?? 'ordinary';
    if (sensitivity === 'prohibited') throw new Error('Prohibited input cannot form a Value Decision.');
    if (sensitivity !== 'ordinary' && !input.transientValueRef) throw new Error('Sensitive Value Decisions require an opaque transient value reference.');
    if (sensitivity === 'ordinary' && input.value === undefined) throw new Error('An explicit Value Decision requires a value.');
    const appended = this.graph.appendRevision({
      artifactId: `value-decision-${input.semanticInputId}`,
      taskId: this.taskId,
      semanticInputId: input.semanticInputId,
      kind: 'value_decision',
      actor,
      dependencies: input.dependencies?.map(ref => ({ ...ref, edgeKind: ref.edgeKind ?? 'decision_basis' })),
      sensitivity,
      ...(sensitivity === 'ordinary' ? { value: input.value } : { transientValueRef: input.transientValueRef }),
    }, input.expectedRevision);
    return appended.ok ? { ok: true, record: appended.record } : { ok: false, reason: 'revision_conflict' };
  }

  /** A user edit is an agent-proposal revision, never an implicit acceptance. */
  recordProposalRevision(input: { semanticInputId: string; expectedRevision: number; value: unknown; dependencies?: readonly ArtifactRef[]; sensitivity?: ArtifactSensitivity }): ReturnType<GovernanceGraph['appendRevision']> {
    const sensitivity = input.sensitivity ?? 'ordinary';
    if (sensitivity !== 'ordinary') throw new Error('Sensitive proposal values must not be inlined.');
    return this.graph.appendRevision({
      artifactId: `proposal-${input.semanticInputId}`,
      taskId: this.taskId,
      semanticInputId: input.semanticInputId,
      kind: 'proposal',
      actor: { kind: 'agent', actorId: 'proposal-revision' },
      dependencies: input.dependencies?.map(ref => ({ ...ref, edgeKind: ref.edgeKind ?? 'proposal_basis' })),
      sensitivity,
      value: input.value,
      valueDigest: randomUUID(),
    }, input.expectedRevision);
  }
}
