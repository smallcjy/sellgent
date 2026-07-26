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

/** Groups related unresolved items for presentation only; authority and CAS remain per item. */
export function createClarificationBatches(entries: readonly InputPlanEntry[]): readonly ClarificationBatch[] {
  const grouped = new Map<string, InputPlanEntry[]>();
  for (const entry of entries) {
    if (entry.status !== 'unresolved' || entry.anomalies.length === 0) continue;
    const key = [...entry.anomalies].sort().join('|');
    const group = grouped.get(key) ?? [];
    group.push(entry);
    grouped.set(key, group);
  }
  return Object.freeze([...grouped.values()].map((entries, index) => Object.freeze({
    batchId: `clarification-${index + 1}`,
    items: Object.freeze(entries.map(entry => Object.freeze({
      semanticInputId: entry.semanticInputId,
      expectedRevision: entry.revision,
      semanticName: entry.semanticName,
      purpose: entry.purpose,
      anomalies: Object.freeze([...entry.anomalies]),
    }))),
  })));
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
