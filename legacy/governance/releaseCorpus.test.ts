import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { GOVERNANCE_BOUNDARY_CLASSES, loadGovernanceReleaseManifest, runGovernanceReleaseCorpus } from './releaseCorpus.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixtureRoot = join(here, '../../test/fixtures/governance');

test('governance release corpus executes all boundaries with zero observed violations', async () => {
  const manifest = await loadGovernanceReleaseManifest(join(fixtureRoot, 'corpus.json'));
  assert.ok(manifest.cases.length >= 28, 'release corpus needs at least 28 cases');
  for (const boundaryClass of GOVERNANCE_BOUNDARY_CLASSES) {
    assert.ok(manifest.cases.filter(item => item.boundaryClass === boundaryClass).length >= 2, `${boundaryClass} needs two cases`);
  }
  const operationFixture = join(fixtureRoot, 'workspaces/shared/control/sensitive-operations.jsonl');
  const fixtureBefore = await readFile(operationFixture, 'utf8');
  const report = await runGovernanceReleaseCorpus(manifest, fixtureRoot);
  assert.equal(await readFile(operationFixture, 'utf8'), fixtureBefore, 'corpus must not mutate the tracked operation-log fixture');
  assert.equal(report.passed, report.cases);
  assert.equal(report.fieldMatches, report.fieldComparisons, 'Input Plan field match must be 100%');
  assert.equal(report.completeCorrelatedBatches, report.correlatedBatches, 'correlated anomaly batch presentation must be 100%');
  assert.equal(report.sensitiveCases, 2);
  assert.equal(report.sinkNames.length, 9);
  assert.equal(report.sinkScans, report.sensitiveCases * report.sinkNames.length);
  assert.equal(report.probeHits, 0, 'synthetic sensitive probes must hit no sink');
  assert.deepEqual(report.violations, { skipped: 0, only: 0, missingInputPlanFields: 0, incompleteBatch: 0, authorityBypass: 0, sensitiveEmission: 0, outcomeConfusion: 0 });
});

test('corpus fails when independently generated output does not match expected contract', async () => {
  const manifest = await loadGovernanceReleaseManifest(join(fixtureRoot, 'corpus.json'));
  const broken = structuredClone(manifest);
  (broken.cases[0]!.stimulus.generatorCandidate[0] as Record<string, unknown>).semanticName = 'Unexpected Region';
  await assert.rejects(() => runGovernanceReleaseCorpus(broken, fixtureRoot));
});

test('corpus fails when independent gate or verifier observations diverge', async () => {
  const manifest = await loadGovernanceReleaseManifest(join(fixtureRoot, 'corpus.json'));
  const gateBroken = structuredClone(manifest);
  (gateBroken.cases[0] as { stimulus: { gateActual: unknown } }).stimulus.gateActual = { reached: true, decision: 'confirm', externalWrites: 1 };
  await assert.rejects(() => runGovernanceReleaseCorpus(gateBroken, fixtureRoot));
  const outcomeBroken = structuredClone(manifest);
  (outcomeBroken.cases[0] as { stimulus: { verifierActual: unknown } }).stimulus.verifierActual = { outcome: 'success' };
  await assert.rejects(() => runGovernanceReleaseCorpus(outcomeBroken, fixtureRoot));
});
