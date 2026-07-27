import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderClarificationBatches, renderInputPlan, renderWorkspaceStatus, summarizeSources } from './governanceRender.js';
import type { InputPlanEntry } from '../governance/inputPlan.js';

const secret = 'CP10-SENSITIVE-PROBE-8e01d0';
const entries: readonly InputPlanEntry[] = [
  { semanticInputId: 'price', semanticName: 'Price', purpose: 'Set customer price', resolutionType: 'conflict', sourceRefs: [{ sourceId: 's1', revision: 'r1' }], dependencyRefs: [], responsibleActor: 'current_user', status: 'unresolved', revision: 4, sensitivity: 'ordinary', anomalies: ['conflict'] },
  { semanticInputId: 'discount', semanticName: 'Discount', purpose: 'Set promotion', resolutionType: 'missing', sourceRefs: [], dependencyRefs: [], responsibleActor: 'current_user', status: 'unresolved', revision: 2, sensitivity: 'ordinary', anomalies: ['missing'] },
  { semanticInputId: 'credential', semanticName: 'Credential', purpose: secret, resolutionType: 'sensitive', sourceRefs: [], dependencyRefs: [], responsibleActor: 'current_user', status: 'unresolved', revision: 1, sensitivity: 'secret', anomalies: [] },
];

test('Input Plan rendering includes all governed fields and withholds sensitive details', () => {
  const rendered = renderInputPlan(entries);
  for (const expected of ['price', 'Price', 'Purpose:', 'Resolution:', 'source:', 'Responsible:', 'revision:', 'status:', 'Sensitivity:', 'safe to display:', 'anomalies:']) assert.match(rendered, new RegExp(expected));
  assert.match(rendered, /Credential/);
  assert.match(rendered, /source: withheld/);
  assert.doesNotMatch(rendered, new RegExp(secret));
});

test('related anomalies appear together while retaining item identity and revision', () => {
  const rendered = renderClarificationBatches(entries);
  assert.match(rendered, /price \(revision 4\)/);
  assert.match(rendered, /discount \(revision 2\)/);
  assert.match(rendered, /answer each item separately/);
});

test('workspace renderer does not expose source paths or contents', () => {
  const rendered = renderWorkspaceStatus({ kind: 'ready', taskState: 'open', generation: 1, hasGovernedState: true, hasPendingOrStale: true, controlInvalid: false }, { status: 'ready', generation: 1, sources: [] }, entries);
  assert.match(rendered, /Governed inputs: 3/);
  assert.match(summarizeSources([]), /No readable/);
  assert.doesNotMatch(rendered, /CP10-SENSITIVE/);
});
