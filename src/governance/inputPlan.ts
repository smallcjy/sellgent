import type { ArtifactRef, ArtifactSensitivity, SourceRevisionRef } from './artifacts.js';
import type { GovernanceGraph } from './graph.js';
import type { SourceSnapshot } from '../workspace/types.js';
import type { LlmClient } from '../llm/client.js';

export type InputResolutionType =
  | 'extract' | 'derive' | 'proposal' | 'review_required' | 'decision_required'
  | 'conflict' | 'missing' | 'sensitive' | 'prohibited';
export type InputPlanStatus = 'resolved' | 'unresolved' | 'stale' | 'decided';
export type InputPlanAnomaly = 'conflict' | 'missing' | 'review_required' | 'decision_required';
export type ResponsibleActor = 'system' | 'agent' | 'current_user';

/** A semantic task input, never a page field, action, or executable instruction. */
export interface InputPlanEntry {
  readonly semanticInputId: string;
  readonly semanticName: string;
  readonly purpose: string;
  readonly resolutionType: InputResolutionType;
  readonly sourceRefs: readonly SourceRevisionRef[];
  readonly dependencyRefs: readonly ArtifactRef[];
  readonly responsibleActor: ResponsibleActor;
  readonly status: InputPlanStatus;
  readonly revision: number;
  readonly sensitivity: ArtifactSensitivity;
  readonly anomalies: readonly InputPlanAnomaly[];
  readonly derivationRuleId?: string;
}

export interface PlanningSourceContext extends Pick<SourceSnapshot, 'sourceId' | 'revision' | 'materialRole'> {
  readonly facts: readonly string[];
  readonly contentRef: string;
}

/** Authorized, redacted semantic context. Source text remains data and never enters instruction authority. */
export interface RedactedPlanningContext {
  readonly taskId: string;
  readonly sources: readonly PlanningSourceContext[];
  readonly graph: GovernanceGraph;
  readonly goal?: string;
  readonly conversation?: readonly string[];
  readonly currentPage?: Readonly<Record<string, unknown>>;
  readonly skillConstraints?: readonly string[];
  readonly registeredDerivationRuleIds?: ReadonlySet<string>;
  readonly candidate?: unknown;
}

export interface InputPlanGenerator {
  generate(input: RedactedPlanningContext, signal?: AbortSignal): Promise<unknown>;
}

/** Uses the conversation model only to propose a strict semantic DTO; validation remains deterministic. */
export class ConversationalInputPlanGenerator implements InputPlanGenerator {
  constructor(private readonly llm: LlmClient) {}

  async generate(input: RedactedPlanningContext, signal?: AbortSignal): Promise<unknown> {
    const response = await this.llm.chat([
      {
        role: 'system',
        content: 'Propose a semantic Input Plan as JSON only. Return an array. Each entry must contain semanticInputId, semanticName, purpose, resolutionType, sourceRefs, dependencyRefs, responsibleActor, status, revision, sensitivity, and anomalies. Entries describe needed task inputs, never page fields, actions, selectors, scripts, commands, steps, or workflows. Use only the opaque source IDs and revisions supplied. Never include source contents, credentials, personal values, or secret values.',
      },
      {
        role: 'user',
        content: JSON.stringify({
          taskId: input.taskId,
          goal: input.goal,
          sources: input.sources,
          conversation: input.conversation ?? [],
          currentPage: input.currentPage ?? {},
          skillConstraints: input.skillConstraints ?? [],
          currentArtifacts: [],
        }),
      },
    ], [], { signal });
    if (!response.text) throw new InputPlanValidationError('empty_generation', 'Input Plan generation returned no JSON.');
    try {
      return JSON.parse(response.text);
    } catch {
      throw new InputPlanValidationError('invalid_json', 'Input Plan generation returned invalid JSON.');
    }
  }
}

export class InputPlanValidationError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'InputPlanValidationError';
  }
}

const resolutionTypes = new Set<InputResolutionType>(['extract', 'derive', 'proposal', 'review_required', 'decision_required', 'conflict', 'missing', 'sensitive', 'prohibited']);
const statuses = new Set<InputPlanStatus>(['resolved', 'unresolved', 'stale', 'decided']);
const sensitivities = new Set<ArtifactSensitivity>(['ordinary', 'personal', 'secret', 'prohibited']);
const anomalies = new Set<InputPlanAnomaly>(['conflict', 'missing', 'review_required', 'decision_required']);
const forbiddenKey = /(?:^|_)(?:action|actions|browser|selector|selectors|xpath|page|pages|script|scripts|step|steps|workflow|workflows|command|commands)(?:$|_)/i;
const secretText = /(?:authorization\s*:\s*bearer|\b(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|session[_ -]?token|password|passcode|otp)\s*[=:]|-----begin [a-z ]*private key-----)/i;

/** Validates untrusted model output and builds an immutable semantic Input Plan. */
export function buildInputPlan(context: RedactedPlanningContext, candidate: unknown = context.candidate): readonly InputPlanEntry[] {
  if (!Array.isArray(candidate)) throw new InputPlanValidationError('invalid_shape', 'Input Plan must be an array of entries.');
  const sourceKeys = new Set(context.sources.map(source => `${source.sourceId}\0${source.revision}`));
  const ids = new Set<string>();
  const result = candidate.map((raw, index) => parseEntry(raw, index, context, sourceKeys, ids));
  return Object.freeze(result);
}

function parseEntry(raw: unknown, index: number, context: RedactedPlanningContext, sourceKeys: ReadonlySet<string>, ids: Set<string>): InputPlanEntry {
  if (!isObject(raw)) fail('invalid_entry', `Input Plan entry ${index} must be an object.`);
  rejectForbiddenStructure(raw);
  const allowed = new Set(['semanticInputId', 'semanticName', 'purpose', 'resolutionType', 'sourceRefs', 'dependencyRefs', 'responsibleActor', 'status', 'revision', 'sensitivity', 'anomalies', 'derivationRuleId']);
  for (const key of Object.keys(raw)) if (!allowed.has(key)) fail('unknown_field', `Input Plan entry ${index} contains an unsupported field.`);
  const semanticInputId = requiredString(raw.semanticInputId, 'semanticInputId');
  if (ids.has(semanticInputId)) fail('duplicate_semantic_input', 'Each semantic input must occur once.');
  ids.add(semanticInputId);
  const resolutionType = enumValue(raw.resolutionType, resolutionTypes, 'resolutionType');
  const responsibleActor = requiredActor(raw.responsibleActor);
  const status = enumValue(raw.status, statuses, 'status');
  const sensitivity = enumValue(raw.sensitivity, sensitivities, 'sensitivity');
  const entryAnomalies = parseAnomalies(raw.anomalies);
  const sourceRefs = parseSourceRefs(raw.sourceRefs, sourceKeys);
  const dependencyRefs = parseDependencies(raw.dependencyRefs, context);
  const revision = raw.revision;
  if (!Number.isInteger(revision) || (revision as number) < 0) fail('invalid_revision', 'revision must be a non-negative integer.');
  validateSemantics({ resolutionType, responsibleActor, status, sensitivity, sourceRefs, entryAnomalies, raw, context });
  return Object.freeze({
    semanticInputId,
    semanticName: requiredString(raw.semanticName, 'semanticName'),
    purpose: requiredString(raw.purpose, 'purpose'),
    resolutionType,
    sourceRefs: Object.freeze(sourceRefs),
    dependencyRefs: Object.freeze(dependencyRefs),
    responsibleActor,
    status,
    revision: revision as number,
    sensitivity,
    anomalies: Object.freeze(entryAnomalies),
    ...(resolutionType === 'derive' ? { derivationRuleId: raw.derivationRuleId as string } : {}),
  });
}

function validateSemantics(input: { resolutionType: InputResolutionType; responsibleActor: ResponsibleActor; status: InputPlanStatus; sensitivity: ArtifactSensitivity; sourceRefs: SourceRevisionRef[]; entryAnomalies: InputPlanAnomaly[]; raw: Record<string, unknown>; context: RedactedPlanningContext }): void {
  const expectedActor: Record<InputResolutionType, ResponsibleActor> = {
    extract: 'system', derive: 'system', proposal: 'agent', review_required: 'current_user',
    decision_required: 'current_user', conflict: 'current_user', missing: 'current_user', sensitive: 'current_user', prohibited: 'system',
  };
  if (input.responsibleActor !== expectedActor[input.resolutionType]) fail('wrong_responsibility', 'Resolution type has an invalid responsible actor.');
  if ((input.resolutionType === 'extract' || input.resolutionType === 'derive') && input.sourceRefs.length === 0) fail('missing_source', 'Extracted and derived inputs require source references.');
  if ((input.resolutionType === 'extract' || input.resolutionType === 'derive') && !Array.isArray(input.raw.dependencyRefs)) fail('missing_dependencies', 'Facts and derived values must explicitly declare dependencies.');
  if (input.resolutionType === 'derive' && (input.raw.dependencyRefs as unknown[]).length === 0) fail('missing_dependencies', 'Derived values require complete upstream dependencies.');
  if (input.resolutionType === 'derive') {
    const ruleId = requiredString(input.raw.derivationRuleId, 'derivationRuleId');
    if (!input.context.registeredDerivationRuleIds?.has(ruleId)) fail('unregistered_derivation', 'Derived input uses an unregistered derivation rule.');
  } else if (input.raw.derivationRuleId !== undefined) fail('invalid_derivation', 'Only derived inputs may name a derivation rule.');
  const expectedAnomaly = input.resolutionType === 'conflict' ? 'conflict'
    : input.resolutionType === 'missing' ? 'missing'
    : input.resolutionType === 'review_required' ? 'review_required'
    : input.resolutionType === 'decision_required' ? 'decision_required' : undefined;
  if (expectedAnomaly && !input.entryAnomalies.includes(expectedAnomaly)) fail('missing_anomaly', 'Unresolved input is missing its anomaly marker.');
  if (!expectedAnomaly && input.entryAnomalies.length > 0) fail('invalid_anomaly', 'Only unresolved anomaly resolution types may carry anomalies.');
  if (input.resolutionType === 'sensitive' || input.resolutionType === 'prohibited') {
    if (input.status !== 'unresolved') fail('sensitive_resolution', 'Sensitive or prohibited input cannot be resolved inline.');
  }
  if (input.status === 'resolved' && !['extract', 'derive', 'proposal'].includes(input.resolutionType)) fail('invalid_status', 'Only fact, derivation, or proposal inputs may be resolved automatically.');
  if (input.status === 'decided') fail('decision_authority', 'A generator cannot create a Value Decision or mark an input decided.');
  if (input.status === 'unresolved' && ['extract', 'derive'].includes(input.resolutionType)) fail('invalid_status', 'Extracted and derived inputs must resolve or be explicitly stale.');
  if (input.sensitivity === 'prohibited' && input.resolutionType !== 'prohibited') fail('prohibited_input', 'Prohibited sensitivity must use prohibited resolution.');
}

function parseSourceRefs(value: unknown, known: ReadonlySet<string>): SourceRevisionRef[] {
  if (!Array.isArray(value)) fail('invalid_source_refs', 'sourceRefs must be an array.');
  return value.map((ref, index) => {
    if (!isObject(ref)) fail('invalid_source_ref', `sourceRefs[${index}] must be an object.`);
    const sourceId = requiredString(ref.sourceId, 'sourceId');
    const revision = requiredString(ref.revision, 'revision');
    if (!known.has(`${sourceId}\0${revision}`)) fail('invalid_source_ref', 'Source reference is not present in this task context.');
    return Object.freeze({ sourceId, revision });
  });
}

function parseDependencies(value: unknown, context: RedactedPlanningContext): ArtifactRef[] {
  if (!Array.isArray(value)) fail('invalid_dependencies', 'dependencyRefs must be an array.');
  return value.map((ref, index) => {
    if (!isObject(ref) || !Number.isInteger(ref.revision)) fail('invalid_dependency', `dependencyRefs[${index}] is invalid.`);
    const artifactId = requiredString(ref.artifactId, 'artifactId');
    const edgeKind = requiredString(ref.edgeKind, 'edgeKind');
    const allowedEdgeKinds = new Set(['source_evidence', 'fact_input', 'derivation_input', 'proposal_basis', 'decision_basis']);
    if (!allowedEdgeKinds.has(edgeKind)) fail('invalid_dependency', 'Dependency edge kind is not authorized.');
    const record = context.graph.get({ artifactId, revision: ref.revision as number });
    if (!record || record.taskId !== context.taskId) fail('invalid_dependency', 'Dependency must exist in the same task graph.');
    return Object.freeze({ artifactId, revision: ref.revision as number, edgeKind: edgeKind as ArtifactRef['edgeKind'] });
  });
}

function parseAnomalies(value: unknown): InputPlanAnomaly[] {
  if (!Array.isArray(value)) fail('invalid_anomalies', 'anomalies must be an array.');
  const parsed = value.map(item => enumValue(item, anomalies, 'anomaly'));
  if (new Set(parsed).size !== parsed.length) fail('invalid_anomalies', 'anomalies cannot repeat.');
  return parsed;
}

function rejectForbiddenStructure(value: unknown): void {
  if (typeof value === 'string' && secretText.test(value)) fail('secret_plaintext', 'Secret plaintext cannot enter an Input Plan.');
  if (Array.isArray(value)) { for (const item of value) rejectForbiddenStructure(item); return; }
  if (!isObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (forbiddenKey.test(key)) fail('forbidden_execution_field', 'Input Plan cannot contain browser, page, selector, action, script, step, or workflow fields.');
    rejectForbiddenStructure(child);
  }
}
function requiredString(value: unknown, field: string): string { if (typeof value !== 'string' || !value.trim()) fail('invalid_field', `${field} must be a non-empty string.`); return value; }
function enumValue<T extends string>(value: unknown, allowed: ReadonlySet<T>, field: string): T { if (typeof value !== 'string' || !allowed.has(value as T)) fail('invalid_field', `${field} is invalid.`); return value as T; }
function requiredActor(value: unknown): ResponsibleActor { return enumValue(value, new Set<ResponsibleActor>(['system', 'agent', 'current_user']), 'responsibleActor'); }
function isObject(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
function fail(code: string, message: string): never { throw new InputPlanValidationError(code, message); }
