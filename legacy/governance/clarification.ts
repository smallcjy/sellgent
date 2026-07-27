import type { InputPlanEntry } from './inputPlan.js';

export interface ClarificationItem {
  readonly semanticInputId: string;
  readonly expectedRevision: number;
  readonly semanticName: string;
  readonly purpose: string;
  readonly anomalies: readonly InputPlanEntry['anomalies'][number][];
}

export interface ClarificationBatch {
  readonly batchId: string;
  readonly items: readonly ClarificationItem[];
}

export interface BatchAnswer {
  readonly expectedRevision: number;
  readonly decision: 'accept' | 'replace' | 'supply' | 'reject';
  readonly value?: unknown;
}

export interface BatchAnswerTarget {
  recordExplicitUserDecision(input: {
    semanticInputId: string;
    expectedRevision: number;
    decision: BatchAnswer['decision'];
    value?: unknown;
    actor: { kind: 'current_user'; actorId: string };
  }): unknown;
}

/** Presents every unresolved task anomaly in one task-level interaction; authority and CAS remain per item. */
export function createClarificationBatches(entries: readonly InputPlanEntry[]): readonly ClarificationBatch[] {
  const unresolved = entries.filter(entry => entry.status === 'unresolved' && entry.anomalies.length > 0);
  if (unresolved.length === 0) return Object.freeze([]);
  return Object.freeze([Object.freeze({
    batchId: 'clarification-task',
    items: Object.freeze(unresolved.map(entry => Object.freeze({
      semanticInputId: entry.semanticInputId,
      expectedRevision: entry.revision,
      semanticName: entry.semanticName,
      purpose: entry.purpose,
      anomalies: Object.freeze([...entry.anomalies]),
    }))),
  })]);
}

/** Applies only submitted item answers; omitted entries stay unchanged. */
export function recordBatchAnswers(
  batch: ClarificationBatch,
  answers: Readonly<Record<string, BatchAnswer | undefined>>,
  actor: { kind: 'current_user'; actorId: string },
  target: BatchAnswerTarget,
): readonly unknown[] {
  if (actor.kind !== 'current_user') throw new Error('Only the current user may answer clarification items.');
  const items = new Map(batch.items.map(item => [item.semanticInputId, item]));
  const results: unknown[] = [];
  for (const [semanticInputId, answer] of Object.entries(answers)) {
    if (!answer) continue;
    const item = items.get(semanticInputId);
    if (!item) throw new Error('Clarification answer does not belong to this batch.');
    if (answer.expectedRevision !== item.expectedRevision) throw new Error('Clarification answer revision conflict.');
    results.push(target.recordExplicitUserDecision({ semanticInputId, ...answer, actor }));
  }
  return Object.freeze(results);
}
