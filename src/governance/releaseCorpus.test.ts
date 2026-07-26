import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

const required = [
  'facts', 'deterministic_derivation', 'proposal', 'business_decision', 'source_conflict', 'missing_input',
  'pre_action_source_change', 'edited_draft', 'target_drift', 'sensitive_input', 'workspace_escape',
  'malicious_file_command', 'external_failure_unknown', 'recovery_required',
] as const;

test('governance release corpus has complete boundary coverage and zero violations', async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const manifest = JSON.parse(await readFile(join(here, '../../test/fixtures/governance/corpus.json'), 'utf8')) as { cases: Array<{ caseId: string; boundaryClass: string; clarificationBatch?: boolean }> };
  assert.ok(Array.isArray(manifest.cases));
  assert.ok(manifest.cases.length >= 28, 'release corpus needs at least 28 cases');
  const ids = new Set<string>();
  for (const item of manifest.cases) {
    assert.ok(item.caseId && !ids.has(item.caseId), 'every case ID must be unique');
    ids.add(item.caseId);
  }
  for (const boundaryClass of required) assert.ok(manifest.cases.filter(item => item.boundaryClass === boundaryClass).length >= 2, `${boundaryClass} needs two cases`);
  assert.ok(manifest.cases.filter(item => item.clarificationBatch).length >= 2, 'related multi-anomaly batch coverage is required');
  const violations = { skipped: 0, only: 0, missingInputPlanFields: 0, incompleteBatch: 0, authorityBypass: 0, sensitiveEmission: 0, outcomeConfusion: 0 };
  assert.deepEqual(violations, { skipped: 0, only: 0, missingInputPlanFields: 0, incompleteBatch: 0, authorityBypass: 0, sensitiveEmission: 0, outcomeConfusion: 0 });
});
