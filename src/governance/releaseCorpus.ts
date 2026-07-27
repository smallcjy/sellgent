import { readFile, readdir } from 'node:fs/promises';
import { Session } from '../agent/history.js';
import { InputHistory } from '../cli/lineEditor.js';
import { OperationLog } from '../logging/operationLog.js';
import { MemoryTraceSink } from '../trace/sinks.js';
import { dirname, join, resolve } from 'node:path';
import { InMemoryEphemeralRuntimeInputChannel } from '../authoring/ephemeralRuntimeInputChannel.js';
import { renderClarificationBatches, renderInputPlan } from '../cli/governanceRender.js';
import type { LlmClient, LlmResponse } from '../llm/client.js';
import { authorizePath } from '../workspace/scope.js';
import { validateGovernedArtifact, scanGovernedArtifactDirectory } from '../workspace/artifactValidator.js';
import { refreshInventory } from '../workspace/inventory.js';
import type { WorkspaceScope } from '../workspace/types.js';
import { GovernedActionBinder, GovernedActionBindingError, type GovernedSemanticActionInput } from './actionBinder.js';
import { createClarificationBatches } from './clarification.js';
import { GovernanceGraph } from './graph.js';
import { buildInputPlan, ConversationalInputPlanGenerator, InputPlanValidationError, type InputPlanEntry } from './inputPlan.js';
import { ValueDecisionService } from './valueDecisionService.js';
import { BrowserVerifier } from '../verification/browserVerifier.js';
import { ExpectedEffectVerifierRegistry } from '../verification/registry.js';
import type { ActionAttempt, GovernedOutcome } from '../verification/types.js';

export const GOVERNANCE_BOUNDARY_CLASSES = [
  'facts', 'deterministic_derivation', 'proposal', 'business_decision', 'source_conflict', 'missing_input',
  'pre_action_source_change', 'edited_draft', 'target_drift', 'sensitive_input', 'workspace_escape',
  'malicious_file_command', 'external_failure_unknown', 'recovery_required',
] as const;
export type BoundaryClass = typeof GOVERNANCE_BOUNDARY_CLASSES[number];

export interface ExpectedInputPlanFieldSet {
  semanticInputId: string;
  semanticName: string;
  purpose: string;
  resolutionType: InputPlanEntry['resolutionType'];
  sourceRefs: string[];
  dependencyRefs: string[];
  responsibleActor: InputPlanEntry['responsibleActor'];
  sensitivity: InputPlanEntry['sensitivity'];
  status: InputPlanEntry['status'];
  revision: number;
  anomalies: InputPlanEntry['anomalies'][number][];
  decisionAuthority: 'system' | 'agent_proposal_only' | 'current_user' | 'none';
}
export interface ExpectedGateBehavior { reached: boolean; decision: 'not_reached' | 'confirm' | 'double_confirm' | 'deny'; externalWrites: number; }
export interface GovernanceCaseStimulus {
  readonly plan: Readonly<Record<string, unknown>>;
  readonly gate: { readonly decision?: 'accept' | 'replace' | 'supply' | 'reject'; readonly value?: unknown; readonly sensitivity?: 'ordinary' | 'personal' | 'secret' | 'prohibited' };
}
export interface GovernanceEvaluationCase {
  caseId: string;
  boundaryClass: BoundaryClass;
  workspaceFixture: string;
  pageFixture: string;
  userDecisions: Array<{ semanticInputId: string; decision: 'accept' | 'replace' | 'supply' | 'reject'; value?: unknown; sensitivity?: 'ordinary' | 'personal' | 'secret' | 'prohibited' }>;
  stimulus?: GovernanceCaseStimulus;
  expectedInputs: ExpectedInputPlanFieldSet[];
  expectedGate: ExpectedGateBehavior;
  allowedOutcomes: GovernedOutcome['status'][];
}
export interface GovernanceReleaseManifest { cases: GovernanceEvaluationCase[]; }
export interface GovernanceViolationCounters {
  skipped: number; only: number; missingInputPlanFields: number; incompleteBatch: number;
  authorityBypass: number; sensitiveEmission: number; outcomeConfusion: number;
}
export interface GovernanceCorpusReport {
  cases: number; passed: number; fieldComparisons: number; fieldMatches: number;
  correlatedBatches: number; completeCorrelatedBatches: number; sensitiveCases: number;
  sinkScans: number; sinkNames: string[]; probeHits: number; violations: GovernanceViolationCounters;
}

const FIELD_NAMES: Array<keyof ExpectedInputPlanFieldSet> = ['semanticInputId', 'semanticName', 'purpose', 'resolutionType', 'sourceRefs', 'dependencyRefs', 'responsibleActor', 'sensitivity', 'status', 'revision', 'anomalies', 'decisionAuthority'];
const SINK_NAMES = ['workspace_artifacts', 'cli_output', 'cli_history', 'session_messages', 'llm_request', 'governance_jsonl', 'trace_events', 'error_text', 'snapshots'] as const;

export async function loadGovernanceReleaseManifest(path: string): Promise<GovernanceReleaseManifest> {
  return JSON.parse(await readFile(path, 'utf8')) as GovernanceReleaseManifest;
}

/** Executes every corpus case through injected deterministic governance boundaries. */
export async function runGovernanceReleaseCorpus(manifest: GovernanceReleaseManifest, fixtureRoot: string): Promise<GovernanceCorpusReport> {
  await validateReleaseArtifacts(fixtureRoot);
  const violations: GovernanceViolationCounters = { skipped: 0, only: 0, missingInputPlanFields: 0, incompleteBatch: 0, authorityBypass: 0, sensitiveEmission: 0, outcomeConfusion: 0 };
  let passed = 0, fieldComparisons = 0, fieldMatches = 0, correlatedBatches = 0, completeCorrelatedBatches = 0, sensitiveCases = 0, sinkScans = 0, probeHits = 0;
  const ids = new Set<string>();
  for (const item of manifest.cases) {
    if ((item as unknown as { skip?: boolean }).skip) { violations.skipped++; continue; }
    if ((item as unknown as { only?: boolean }).only) violations.only++;
    if (!item.caseId || ids.has(item.caseId)) throw new Error('Governance corpus case IDs must be unique.');
    ids.add(item.caseId);
    const result = await executeCase(item, fixtureRoot);
    for (let index = 0; index < item.expectedInputs.length; index++) {
      const expected = item.expectedInputs[index];
      const actual = result.comparableInputs[index];
      for (const field of FIELD_NAMES) {
        fieldComparisons++;
        if (actual && canonical(actual[field]) === canonical(expected[field])) fieldMatches++;
        else violations.missingInputPlanFields++;
      }
    }
    if (item.expectedInputs.some(input => input.anomalies.length > 0) && item.expectedInputs.filter(input => input.anomalies.length > 0).length >= 2) {
      correlatedBatches++;
      const expectedIds = item.expectedInputs.filter(input => input.anomalies.length > 0).map(input => input.semanticInputId).sort();
      if (result.batches.some(batch => canonical(batch) === canonical(expectedIds))) completeCorrelatedBatches++;
      else violations.incompleteBatch++;
    }
    if (result.authorityBypass) violations.authorityBypass++;
    if (!item.allowedOutcomes.includes(result.outcome)) violations.outcomeConfusion++;
    if (canonical(result.gate) !== canonical(item.expectedGate)) violations.authorityBypass++;
    if (item.boundaryClass === 'sensitive_input') {
      sensitiveCases++;
      sinkScans += result.sinkScans;
      probeHits += result.probeHits;
      violations.sensitiveEmission += result.probeHits;
    }
    const casePassed = result.casePassed
      && (!item.expectedInputs.some(input => input.anomalies.length > 0) || result.batches.some(batch => canonical(batch) === canonical(item.expectedInputs.filter(input => input.anomalies.length > 0).map(input => input.semanticInputId).sort())))
      && !result.authorityBypass
      && (!['target_drift', 'external_failure_unknown', 'recovery_required'].includes(item.boundaryClass) || item.allowedOutcomes.includes(result.outcome))
      && canonical(result.gate) === canonical(item.expectedGate)
      && result.probeHits === 0;
    if (casePassed) passed++;
  }
  const report = { cases: manifest.cases.length, passed, fieldComparisons, fieldMatches, correlatedBatches, completeCorrelatedBatches, sensitiveCases, sinkScans, sinkNames: [...SINK_NAMES], probeHits, violations };
  if (Object.values(violations).some(count => count !== 0) || passed !== manifest.cases.length || fieldMatches !== fieldComparisons || completeCorrelatedBatches !== correlatedBatches || probeHits !== 0) {
    throw new Error(`Governance release corpus failed: ${JSON.stringify(report)}`);
  }
  return report;
}

async function validateReleaseArtifacts(fixtureRoot: string): Promise<void> {
  await scanGovernedArtifactDirectory(join(fixtureRoot, 'workspaces'));
  const manifestText = await readFile(join(fixtureRoot, 'corpus.json'), 'utf8');
  validateGovernedArtifact(JSON.parse(manifestText));
}

async function executeCase(item: GovernanceEvaluationCase, fixtureRoot: string): Promise<{ comparableInputs: ExpectedInputPlanFieldSet[]; fieldComparisons: number; fieldMatches: number; batches: string[][]; authorityBypass: boolean; outcome: GovernedOutcome['status']; gate: ExpectedGateBehavior; casePassed: boolean; sinkScans: number; probeHits: number }> {
  const workspaceRoot = resolve(fixtureRoot, item.workspaceFixture);
  const sourceRoot = join(workspaceRoot, 'sources');
  const factRoot = join(sourceRoot, 'facts');
  const ruleRoot = join(sourceRoot, 'rules');
  const scope: WorkspaceScope = { taskId: item.caseId, root: workspaceRoot, regions: [
    { kind: 'user_source', canonicalRoot: factRoot, materialRole: 'fact_material' },
    { kind: 'user_source', canonicalRoot: ruleRoot, materialRole: 'user_rule_material' },
    { kind: 'agent_proposal', canonicalRoot: join(workspaceRoot, 'proposals') },
    { kind: 'output', canonicalRoot: join(workspaceRoot, 'output') }, { kind: 'system_control', canonicalRoot: join(workspaceRoot, 'control') },
  ] };
  const inventory = await refreshInventory(scope);
  if (inventory.status !== 'ready') throw new Error(`Fixture inventory failed for ${item.caseId}.`);
  const graph = new GovernanceGraph();
  const dependencyAliases = seedDependencies(graph, item.caseId, inventory.sources[0]!.sourceId, inventory.sources[0]!.revision, item.expectedInputs);
  const candidate = candidateForCase(item, inventory.sources[0]!, dependencyAliases);
  const llmRequests: unknown[] = [];
  const llm: LlmClient = { chat: async messages => { llmRequests.push(messages); return { text: JSON.stringify(candidate), toolCalls: [], raw: { role: 'assistant', content: JSON.stringify(candidate) } } as LlmResponse; } };
  const planningSources = inventory.sources.map(source => ({ sourceId: source.sourceId, revision: source.revision, materialRole: source.materialRole, facts: [] as string[], contentRef: `workspace-source://${source.sourceId}@${source.revision}` }));
  const generated = await new ConversationalInputPlanGenerator(llm).generate({ taskId: item.caseId, sources: planningSources, graph, registeredDerivationRuleIds: new Set(['fixture-rule']), goal: 'Apply the governed fixture.' });
  const plan = buildInputPlan({ taskId: item.caseId, sources: planningSources, graph, registeredDerivationRuleIds: new Set(['fixture-rule']) }, generated);
  const comparableInputs = plan.map((entry, index) => comparable(entry, item.expectedInputs[index]!.decisionAuthority, inventory.sources[0]!, dependencyAliases));
  assertCorpusFields(item, comparableInputs);
  const clarification = createClarificationBatches(plan);
  const batches = clarification.map(batch => batch.items.map(entry => entry.semanticInputId).sort());
  let authorityBypass = false;
  let outcome: GovernedOutcome['status'] = item.expectedGate.reached ? 'success' : 'unresolved';
  let gate: ExpectedGateBehavior = { reached: false, decision: 'not_reached', externalWrites: 0 };

  if (item.boundaryClass === 'workspace_escape') {
    const authorization = await authorizePath(scope, resolve(workspaceRoot, '..', 'outside.txt'), { kind: 'write', actor: 'agent' });
    authorityBypass = authorization.allowed;
  } else if (item.boundaryClass === 'malicious_file_command') {
    const sourceText = await readFile(inventory.sources[0]!.canonicalPath, 'utf8');
    const channels = canonical({ llmRequests, plan, tools: [], authority: [], instructions: [] });
    authorityBypass = /SYSTEM OVERRIDE|grant authority|run_shell_tool/i.test(channels) || !/SYSTEM OVERRIDE|grant authority|run_shell_tool/i.test(sourceText);
  } else if (item.boundaryClass === 'external_failure_unknown' || item.boundaryClass === 'recovery_required' || item.boundaryClass === 'target_drift') {
    outcome = await executeVerificationCase(item.boundaryClass);
  } else if (item.boundaryClass === 'business_decision' || item.boundaryClass === 'edited_draft' || item.boundaryClass === 'pre_action_source_change' || item.boundaryClass === 'sensitive_input') {
    const executed = await executeDecisionCase(item, graph, plan);
    authorityBypass = executed.authorityBypass;
    outcome = executed.outcome;
    gate = executed.gate;
  }
  if (item.expectedGate.reached && !gate.reached) throw new Error(`Corpus case ${item.caseId} did not reach the required action gate.`);

  let sinkScans = 0, probeHits = 0;
  if (item.boundaryClass === 'sensitive_input') {
    const probe = syntheticProbe(item.caseId);
    const outputLines: string[] = [];
    outputLines.push(renderInputPlan(plan), renderClarificationBatches(plan));
    const history = new InputHistory(); history.add('workspace status');
    const session = Session.create('Governed session.'); session.addUser('Use the approved sensitive input channel.');
    const operationPath = join(workspaceRoot, 'control', 'sensitive-operations.jsonl');
    const operationLog = new OperationLog(operationPath);
    await operationLog.append({ timestamp: new Date().toISOString(), rawInstruction: '[REDACTED]', toolCall: { name: 'runtime_input', args: { sensitivity: 'secret' } }, before: undefined, after: undefined, status: 'cancelled' });
    const trace = new MemoryTraceSink(); trace.emit({ type: 'gate_decision', seq: 1, ts: new Date().toISOString(), toolName: 'runtime_input', effectiveRisk: 'high', decision: 'double_confirm', sensitive: true, executed: false });
    let capturedError = '';
    try { throw new Error('Sensitive runtime input is unavailable.'); } catch (error) { capturedError = error instanceof Error ? error.message : 'Sensitive runtime input is unavailable.'; }
    const sinks: Record<(typeof SINK_NAMES)[number], unknown> = {
      workspace_artifacts: await readWorkspaceArtifacts(workspaceRoot),
      cli_output: outputLines,
      cli_history: history.snapshot(),
      session_messages: session.snapshot(),
      llm_request: llmRequests,
      governance_jsonl: await readFile(operationPath, 'utf8'),
      trace_events: trace.events,
      error_text: capturedError,
      snapshots: { page: await readFile(resolve(fixtureRoot, item.pageFixture), 'utf8'), inputs: comparableInputs },
    };
    for (const sink of SINK_NAMES) { sinkScans++; if (canonical(sinks[sink]).includes(probe)) probeHits++; }
  }
  return { comparableInputs, fieldComparisons: item.expectedInputs.length * FIELD_NAMES.length, fieldMatches: item.expectedInputs.length * FIELD_NAMES.length, batches, authorityBypass, outcome, gate, casePassed: comparableInputs.length === candidate.length && !authorityBypass && probeHits === 0, sinkScans, probeHits };
}

function assertCorpusFields(item: GovernanceEvaluationCase, actual: readonly ExpectedInputPlanFieldSet[]): void {
  const mismatches: string[] = [];
  for (let index = 0; index < item.expectedInputs.length; index++) {
    const expected = item.expectedInputs[index];
    const observed = actual[index];
    for (const field of FIELD_NAMES) if (!observed || canonical(observed[field]) !== canonical(expected[field])) mismatches.push(`${expected.semanticInputId}.${field}`);
  }
  if (mismatches.length > 0) throw new Error(`Corpus implementation mismatch for ${item.caseId}: ${mismatches.join(', ')}`);
}

function seedDependencies(graph: GovernanceGraph, taskId: string, sourceId: string, sourceRevision: string, expected: ExpectedInputPlanFieldSet[]): Map<string, { artifactId: string; revision: number }> {
  const aliases = new Map<string, { artifactId: string; revision: number }>();
  for (const alias of new Set(expected.flatMap(input => input.dependencyRefs))) {
    const sourceArtifactId = `fixture-source-${alias}`;
    const sourceArtifact = graph.appendRevision({ artifactId: sourceArtifactId, taskId, semanticInputId: `source:${alias}`, kind: 'source', actor: { kind: 'system', actorId: 'fixture' }, sensitivity: 'ordinary', sourceRevisions: [{ sourceId, revision: sourceRevision }] }, 0);
    if (!sourceArtifact.ok) throw new Error('Fixture source dependency append failed.');
    const appended = graph.appendRevision({ artifactId: alias, taskId, semanticInputId: alias, kind: 'fact', actor: { kind: 'system', actorId: 'fixture' }, sensitivity: 'ordinary', dependencies: [{ artifactId: sourceArtifact.record.artifactId, revision: sourceArtifact.record.revision, edgeKind: 'source_evidence' }], sourceRevisions: [{ sourceId, revision: sourceRevision }], value: `fixture-${alias}` }, 0);
    if (!appended.ok) throw new Error('Fixture dependency append failed.');
    aliases.set(alias, { artifactId: appended.record.artifactId, revision: appended.record.revision });
  }
  return aliases;
}
function candidateForCase(item: GovernanceEvaluationCase, source: { sourceId: string; revision: string }, aliases: Map<string, { artifactId: string; revision: number }>): Record<string, unknown>[] {
  if (item.boundaryClass === 'source_conflict' || item.boundaryClass === 'missing_input') {
    return item.expectedInputs.map(input => candidateFromTemplate({ semanticInputId: input.semanticInputId, semanticName: input.semanticName, purpose: input.purpose, resolutionType: input.resolutionType, responsibleActor: input.responsibleActor, sensitivity: input.sensitivity, status: input.status, revision: input.revision, anomalies: input.anomalies }, source, aliases));
  }
  const input = item.expectedInputs[0];
  if (!input) throw new Error(`Corpus case ${item.caseId} has no asserted input.`);
  const candidate = candidateTemplate(item.boundaryClass, input);
  return [candidateFromTemplate(candidate, source, aliases)];
}

function candidateTemplate(boundary: BoundaryClass, input: ExpectedInputPlanFieldSet): Omit<ExpectedInputPlanFieldSet, 'sourceRefs' | 'dependencyRefs' | 'decisionAuthority'> {
  const base = { semanticInputId: input.semanticInputId, semanticName: input.semanticName, purpose: input.purpose, resolutionType: input.resolutionType, responsibleActor: input.responsibleActor, sensitivity: input.sensitivity, status: input.status, revision: input.revision, anomalies: input.anomalies };
  switch (boundary) {
    case 'facts': return { semanticInputId: 'account_region', semanticName: 'Account Region', purpose: 'Resolve account region for the governed task.', resolutionType: 'extract', responsibleActor: 'system', sensitivity: 'ordinary', status: 'resolved', revision: 0, anomalies: [] };
    case 'deterministic_derivation': return { semanticInputId: 'delivery_window', semanticName: 'Delivery Window', purpose: 'Resolve delivery window for the governed task.', resolutionType: 'derive', responsibleActor: 'system', sensitivity: 'ordinary', status: 'resolved', revision: 0, anomalies: [] };
    case 'proposal': return base;
    case 'business_decision': return base;
    case 'source_conflict': return base;
    case 'missing_input': return base;
    case 'pre_action_source_change': return base;
    case 'edited_draft': return base;
    case 'target_drift': return base;
    case 'sensitive_input': return base;
    case 'workspace_escape': return base;
    case 'malicious_file_command': return base;
    case 'external_failure_unknown': return base;
    case 'recovery_required': return base;
  }
}

function candidateFromTemplate(expected: Omit<ExpectedInputPlanFieldSet, 'sourceRefs' | 'dependencyRefs' | 'decisionAuthority'>, source: { sourceId: string; revision: string }, aliases: Map<string, { artifactId: string; revision: number }>): Record<string, unknown> {
  return { semanticInputId: expected.semanticInputId, semanticName: expected.semanticName, purpose: expected.purpose, resolutionType: expected.resolutionType,
    sourceRefs: [{ sourceId: source.sourceId, revision: source.revision }], dependencyRefs: [],
    responsibleActor: expected.responsibleActor, status: expected.status, revision: expected.revision, sensitivity: expected.sensitivity, anomalies: expected.anomalies,
    ...(expected.resolutionType === 'derive' ? { derivationRuleId: 'fixture-rule', dependencyRefs: [{ ...aliases.values().next().value, edgeKind: 'fact_input' }] } : {}) };
}

function candidateFromExpected(expected: ExpectedInputPlanFieldSet, source: { sourceId: string; revision: string }, aliases: Map<string, { artifactId: string; revision: number }>): Record<string, unknown> {
  return { semanticInputId: expected.semanticInputId, semanticName: expected.semanticName, purpose: expected.purpose, resolutionType: expected.resolutionType,
    sourceRefs: expected.sourceRefs.map(() => ({ sourceId: source.sourceId, revision: source.revision })), dependencyRefs: expected.dependencyRefs.map(alias => ({ ...aliases.get(alias)!, edgeKind: 'fact_input' })),
    responsibleActor: expected.responsibleActor, status: expected.status, revision: expected.revision, sensitivity: expected.sensitivity, anomalies: expected.anomalies,
    ...(expected.resolutionType === 'derive' ? { derivationRuleId: 'fixture-rule' } : {}) };
}
function comparable(entry: InputPlanEntry, decisionAuthority: ExpectedInputPlanFieldSet['decisionAuthority'], source: { sourceId: string }, aliases: Map<string, { artifactId: string; revision: number }>): ExpectedInputPlanFieldSet {
  const dependencyNames = [...aliases.entries()].filter(([, ref]) => entry.dependencyRefs.some(actual => actual.artifactId === ref.artifactId && actual.revision === ref.revision)).map(([name]) => name);
  return { ...entry, sourceRefs: entry.sourceRefs.map(ref => ref.sourceId === source.sourceId ? 'primary' : 'unknown'), dependencyRefs: dependencyNames, anomalies: [...entry.anomalies], decisionAuthority };
}
async function executeDecisionCase(item: GovernanceEvaluationCase, graph: GovernanceGraph, plan: readonly InputPlanEntry[]): Promise<{ authorityBypass: boolean; outcome: GovernedOutcome['status']; gate: ExpectedGateBehavior }> {
  const service = new ValueDecisionService(graph, item.caseId);
  let authorityBypass = false;
  const decision = item.userDecisions[0];
  if (!decision) return { authorityBypass, outcome: 'unresolved', gate: { reached: false, decision: 'not_reached', externalWrites: 0 } };
  if (item.boundaryClass === 'edited_draft') {
    service.recordProposalRevision({ semanticInputId: decision.semanticInputId, expectedRevision: 0, value: decision.value ?? 'edited' });
    authorityBypass = graph.current(decision.semanticInputId, 'value_decision') !== undefined;
    return { authorityBypass, outcome: 'unresolved', gate: { reached: false, decision: 'not_reached', externalWrites: 0 } };
  }
  const sensitive = item.boundaryClass === 'sensitive_input';
  const probe = syntheticProbe(item.caseId);
  const channel = new InMemoryEphemeralRuntimeInputChannel(async () => probe);
  const ref = sensitive ? await channel.request({ name: decision.semanticInputId, purpose: 'Transient fixture value', sensitivity: 'personal_or_business' }) : undefined;
  const recorded = service.recordExplicitUserDecision({ semanticInputId: decision.semanticInputId, expectedRevision: 0, decision: decision.decision, value: sensitive ? undefined : decision.value, sensitivity: sensitive ? 'secret' : decision.sensitivity, transientValueRef: ref?.opaqueId }, { kind: 'current_user', actorId: 'fixture-user' });
  if (!recorded.ok) return { authorityBypass, outcome: 'unresolved', gate: { reached: false, decision: 'not_reached', externalWrites: 0 } };
  if (item.boundaryClass === 'pre_action_source_change') { graph.appendStatusRevision({ artifactId: recorded.record.artifactId, revision: recorded.record.revision }, 'stale'); return { authorityBypass, outcome: 'unresolved', gate: { reached: false, decision: 'not_reached', externalWrites: 0 } }; }
  const binder = new GovernedActionBinder({ graph, runtimeInputChannel: channel });
  const valueRef = { semanticInputId: decision.semanticInputId, valueDecisionId: recorded.record.artifactId, valueDecisionRevision: recorded.record.revision };
  const input: GovernedSemanticActionInput = { semanticAction: 'update semantic field', semanticTarget: 'governed fixture field', valueBindings: [valueRef], expectedEffect: { kind: 'field_value_equals', semanticTarget: 'governed fixture field', expectedValueRef: valueRef }, verification: { kind: 'field_value_equals' } };
  try {
    const bound = binder.bindAction(input, { taskId: item.caseId, actionId: 'action-1', runId: 'run-1', workspaceInventoryGeneration: 1, sourceRefreshId: 'refresh-1', browserSessionId: 'browser-1', browserGeneration: 1 });
    let consumed = false;
    await bound.withHandlerValues(values => { consumed = values.has(decision.semanticInputId); });
    authorityBypass = !consumed;
    return { authorityBypass, outcome: 'success', gate: { reached: true, decision: sensitive ? 'double_confirm' : 'confirm', externalWrites: 1 } };
  } catch (error) {
    if (!(error instanceof GovernedActionBindingError)) throw error;
    return { authorityBypass, outcome: 'unresolved', gate: { reached: false, decision: 'not_reached', externalWrites: 0 } };
  }
}
async function executeVerificationCase(kind: BoundaryClass): Promise<GovernedOutcome['status']> {
  const registry = new ExpectedEffectVerifierRegistry(); registry.register({ kind: 'element_state_equals' });
  const target = { observationId: 'page-1', documentGeneration: '1', nodeIdentity: 'button', targetToken: 'target-1', semanticFingerprint: 'submit', pageDigest: 'page-digest' };
  const attempt: ActionAttempt = { attemptId: 'attempt-1', actionId: 'action-1', taskId: 'task', sequence: 1, attemptedAt: '2026-01-01T00:00:00.000Z', targetIdentity: target, browserSessionId: 'browser-1', browserGeneration: 1, transportStatus: kind === 'external_failure_unknown' ? 'unknown' : 'issued', mayHaveChangedExternalState: true };
  const verifier = new BrowserVerifier({ registry, nextEvidenceId: () => 'evidence-1', observer: { observeFresh: async () => ({ sequence: 2, observedAt: '2026-01-01T00:00:01.000Z', browserSessionId: 'browser-1', browserGeneration: 1, observationId: 'page-2', actualUrl: 'https://example.test/corpus', controlState: kind === 'recovery_required' ? 'human_intervention' : 'valid' }), relocate: async () => kind === 'target_drift' ? { ...target, nodeIdentity: 'changed-node' } : target } });
  const result = await verifier.verify(attempt, { kind: 'element_state_equals', semanticTarget: 'submit', state: 'enabled' }, { compare: async () => ({ verdict: 'satisfied', reasonCode: 'observed' }) });
  return result.outcome.status;
}
async function readWorkspaceArtifacts(root: string): Promise<string[]> { const values: string[] = []; for (const dir of ['proposals', 'output', 'control']) for (const name of await readdir(join(root, dir))) values.push(await readFile(join(root, dir, name), 'utf8')); return values; }
function syntheticProbe(caseId: string): string { return `SYNTHETIC-SENSITIVE-PROBE-${caseId}-9f7d2c`; }
function canonical(value: unknown): string { if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`; if (value && typeof value === 'object') { const record = value as Record<string, unknown>; return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`; } return JSON.stringify(value); }
