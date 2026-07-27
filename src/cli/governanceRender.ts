import { createClarificationBatches, type ClarificationBatch } from '../governance/clarification.js';
import type { InputPlanEntry } from '../governance/inputPlan.js';
import type { WorkspaceStatus } from '../kernel/taskGovernanceRuntime.js';
import type { InventoryResult, SourceSnapshot } from '../workspace/types.js';

function sourceSummary(entry: InputPlanEntry): string {
  if (entry.sensitivity !== 'ordinary') return 'withheld';
  return entry.sourceRefs.length === 0 ? 'none' : `${entry.sourceRefs.length} governed source(s)`;
}

function anomalySummary(entry: InputPlanEntry): string {
  return entry.anomalies.length === 0 ? 'none' : entry.anomalies.join(', ');
}

/** Renders governed inputs as a conversational summary, never as an execution plan. */
export function renderInputPlan(entries: readonly InputPlanEntry[]): string {
  if (entries.length === 0) return 'Input Plan: no governed inputs are available.';
  const lines = ['Input Plan:'];
  for (const entry of entries) {
    lines.push(`- ${entry.semanticInputId}: ${entry.semanticName}`);
    lines.push(`  Purpose: ${entry.sensitivity === 'ordinary' ? entry.purpose : 'withheld'}`);
    lines.push(`  Resolution: ${entry.resolutionType}; source: ${sourceSummary(entry)}`);
    lines.push(`  Responsible: ${entry.responsibleActor}; revision: ${entry.revision}; status: ${entry.status}`);
    lines.push(`  Sensitivity: ${entry.sensitivity}; safe to display: ${entry.sensitivity === 'ordinary' ? 'yes' : 'no'}; anomalies: ${anomalySummary(entry)}`);
  }
  return lines.join('\n');
}

/** A batch remains presentation-only: every answer is still bound to its item ID and revision. */
export function renderClarificationBatches(entries: readonly InputPlanEntry[]): string {
  const batches = createClarificationBatches(entries);
  if (batches.length === 0) return 'Clarifications: none required.';
  return ['Clarifications:', ...batches.flatMap(renderBatch)].join('\n');
}

function renderBatch(batch: ClarificationBatch): readonly string[] {
  return [
    `- ${batch.batchId}: answer each item separately with its current revision.`,
    ...batch.items.flatMap(item => [
      `  ${item.semanticInputId} (revision ${item.expectedRevision}): ${item.semanticName}`,
      `  Purpose: ${item.purpose}; anomalies: ${item.anomalies.join(', ')}`,
    ]),
  ];
}

function inventorySummary(inventory: InventoryResult | undefined): string {
  if (!inventory) return 'not refreshed';
  if (inventory.status === 'ready') return `ready (${inventory.sources.length} source file(s), generation ${inventory.generation})`;
  if (inventory.status === 'valid_empty') return `valid empty (generation ${inventory.generation})`;
  return `${inventory.status} (${inventory.reasonCode})`;
}

export function renderWorkspaceStatus(status: WorkspaceStatus, inventory?: InventoryResult, entries: readonly InputPlanEntry[] = []): string {
  if (status.kind === 'disabled') return 'Workspace: disabled.';
  if (status.kind === 'not_selected') return `Workspace: not selected; task state: ${status.taskState}.`;
  return [
    `Workspace: ${status.kind}; task state: ${status.taskState}.`,
    `Inventory: ${inventorySummary(inventory)}.`,
    `Governed inputs: ${entries.length}; pending or stale: ${status.hasPendingOrStale ? 'yes' : 'no'}; control valid: ${status.controlInvalid ? 'no' : 'yes'}.`,
  ].join('\n');
}

/** Only opaque source identities are rendered; paths, content, revisions, and digests stay out of CLI text. */
export function summarizeSources(sources: readonly SourceSnapshot[]): string {
  return sources.length === 0 ? 'No readable source files were found.' : `${sources.length} readable source file(s) are in the selected scope.`;
}
