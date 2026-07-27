import { createHash } from 'node:crypto';
import type { EphemeralRuntimeInputChannel, RuntimeInputRef } from '../authoring/ephemeralRuntimeInputChannel.js';
import type { ArtifactActor, ArtifactRecord, ArtifactRef } from './artifacts.js';
import type { GovernanceGraph } from './graph.js';

export interface ValueDecisionRef {
  readonly semanticInputId: string;
  readonly valueDecisionId: string;
  readonly valueDecisionRevision: number;
}

export type ExpectedEffectSpec =
  | { readonly kind: 'field_value_equals'; readonly semanticTarget: string; readonly expectedValueRef: ValueDecisionRef }
  | { readonly kind: 'navigation_matches'; readonly originDigest: string; readonly pathPattern: string }
  | { readonly kind: 'element_state_equals'; readonly semanticTarget: string; readonly state: string }
  | { readonly kind: 'object_status_equals'; readonly objectIdentity: string; readonly status: string };

/** Verification is intentionally semantic; the verifier owns observations and browser mechanics. */
export interface VerificationExpectationSpec {
  readonly kind: ExpectedEffectSpec['kind'];
}

/** The only action description visible to a planner. */
export interface GovernedSemanticActionInput {
  readonly semanticAction: string;
  readonly semanticTarget: string;
  readonly valueBindings: readonly ValueDecisionRef[];
  readonly expectedEffect: ExpectedEffectSpec;
  readonly verification: VerificationExpectationSpec;
}

/** Kernel-issued action identity. Never accept this from model-visible input. */
export interface GovernedActionContext {
  readonly taskId: string;
  readonly actionId: string;
  readonly runId: string;
  readonly workspaceInventoryGeneration: number;
  readonly sourceRefreshId: string;
  readonly browserSessionId: string;
  readonly browserGeneration: number;
}

export interface BoundDecisionRef extends ArtifactRef {
  readonly semanticInputId: string;
  readonly actor: Pick<ArtifactActor, 'kind' | 'actorId'>;
  readonly sensitivity: ArtifactRecord['sensitivity'];
}

export interface BoundGovernedAction {
  readonly context: Readonly<GovernedActionContext>;
  readonly input: Readonly<GovernedSemanticActionInput>;
  readonly decisionRefs: readonly Readonly<BoundDecisionRef>[];
  /** Safe to store or display: it contains no values, hashes, or transient handles. */
  readonly safeRecord: Readonly<{ taskId: string; actionId: string; runId: string; bindingDigest: string; decisionRefs: readonly Readonly<BoundDecisionRef>[] }>;
  readonly bindingDigest: string;
  /** Resolves values only during deterministic handler invocation, then disposes all sensitive handles. */
  withHandlerValues<T>(handler: (values: ReadonlyMap<string, unknown>) => Promise<T> | T): Promise<T>;
  dispose(): void;
}

export class GovernedActionBindingError extends Error {
  constructor(readonly code: 'invalid_schema' | 'forbidden_model_field' | 'invalid_decision' | 'stale' | 'sensitive_value_unavailable', message: string) {
    super(message);
    this.name = 'GovernedActionBindingError';
  }
}

export interface ActionBinderDeps {
  readonly graph: GovernanceGraph;
  readonly runtimeInputChannel?: EphemeralRuntimeInputChannel;
}

/**
 * Binds model semantics to current authority records without exposing browser commands,
 * authority material, or sensitive values. This class deliberately has no execution dependency.
 */
export class GovernedActionBinder {
  constructor(private readonly deps: ActionBinderDeps) {}

  bindAction(input: GovernedSemanticActionInput, context: GovernedActionContext): BoundGovernedAction {
    validateInput(input);
    validateContext(context);
    const decisions = input.valueBindings.map(binding => this.requireDecision(binding, context));
    const decisionRefs = Object.freeze(decisions.map(toBoundRef));
    const frozenContext = freezeContext(context);
    const frozenInput = freezeInput(input);
    const digest = canonicalDigest(frozenInput, frozenContext, decisionRefs);
    let disposed = false;

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      for (const decision of decisions) {
        if (decision.sensitivity === 'personal' || decision.sensitivity === 'secret') {
          this.deps.runtimeInputChannel?.dispose(toRuntimeRef(decision));
        }
      }
    };
    const withHandlerValues = async <T>(handler: (values: ReadonlyMap<string, unknown>) => Promise<T> | T): Promise<T> => {
      if (disposed) throw new GovernedActionBindingError('sensitive_value_unavailable', 'Governed action values are unavailable.');
      const values = new Map<string, unknown>();
      try {
        for (const decision of decisions) {
          if (decision.sensitivity === 'ordinary') values.set(decision.semanticInputId, decision.value);
          else values.set(decision.semanticInputId, this.consumeSensitive(decision, context.actionId));
        }
        return await handler(values);
      } finally {
        values.clear();
        dispose();
      }
    };
    const safeRecord = Object.freeze({ taskId: context.taskId, actionId: context.actionId, runId: context.runId, bindingDigest: digest, decisionRefs });
    return Object.freeze({ context: frozenContext, input: frozenInput, decisionRefs, safeRecord, bindingDigest: digest, withHandlerValues, dispose });
  }

  /** Re-reads all exact decision refs after confirmation without replacing or consuming transient values. */
  revalidateExact(binding: BoundGovernedAction, context: GovernedActionContext): BoundGovernedAction {
    if (!sameContext(binding.context, context)) throw new GovernedActionBindingError('stale', 'Governed action context changed after confirmation.');
    const currentRefs = binding.input.valueBindings.map(ref => toBoundRef(this.requireDecision(ref, context)));
    if (canonicalJson(currentRefs) !== canonicalJson(binding.decisionRefs)) {
      throw new GovernedActionBindingError('stale', 'Governed action binding changed after confirmation.');
    }
    return binding;
  }

  private requireDecision(binding: ValueDecisionRef, context: GovernedActionContext): ArtifactRecord {
    const record = this.deps.graph.get({ artifactId: binding.valueDecisionId, revision: binding.valueDecisionRevision });
    if (!record || record.kind !== 'value_decision' || record.semanticInputId !== binding.semanticInputId || record.taskId !== context.taskId || record.status !== 'current' || record.actor.kind !== 'current_user') {
      throw new GovernedActionBindingError('invalid_decision', 'Value Decision is not a current decision of this task.');
    }
    const current = this.deps.graph.current(binding.semanticInputId, 'value_decision');
    if (!current || current.artifactId !== record.artifactId || current.revision !== record.revision) {
      throw new GovernedActionBindingError('stale', 'Value Decision is no longer current.');
    }
    if (record.sensitivity === 'prohibited') throw new GovernedActionBindingError('invalid_decision', 'Prohibited input cannot bind an action.');
    if ((record.sensitivity === 'personal' || record.sensitivity === 'secret') && (!record.transientValueRef || !this.deps.runtimeInputChannel)) {
      throw new GovernedActionBindingError('sensitive_value_unavailable', 'Sensitive Value Decision has no transient channel.');
    }
    return record;
  }

  private consumeSensitive(decision: ArtifactRecord, actionId: string): string {
    if (!this.deps.runtimeInputChannel) throw new GovernedActionBindingError('sensitive_value_unavailable', 'Sensitive runtime input channel is unavailable.');
    try { return this.deps.runtimeInputChannel.consumeOnce(toRuntimeRef(decision), actionId); }
    catch { throw new GovernedActionBindingError('sensitive_value_unavailable', 'Sensitive runtime input is unavailable.'); }
  }
}

export function canonicalDigest(input: GovernedSemanticActionInput, context: GovernedActionContext, decisionRefs: readonly BoundDecisionRef[]): string {
  return createHash('sha256').update(canonicalJson({
    taskId: context.taskId, actionId: context.actionId, runId: context.runId,
    semanticAction: input.semanticAction, semanticTarget: input.semanticTarget,
    decisions: decisionRefs.map(ref => ({ semanticInputId: ref.semanticInputId, artifactId: ref.artifactId, revision: ref.revision, actor: ref.actor })),
    expectedEffect: input.expectedEffect, verification: input.verification,
    workspaceInventoryGeneration: context.workspaceInventoryGeneration, sourceRefreshId: context.sourceRefreshId,
    browserSessionId: context.browserSessionId, browserGeneration: context.browserGeneration,
  })).digest('hex');
}

const forbiddenKey = /(?:selector|xpath|coordinate|\bcdp\b|\beval\b|browser[_-]?command|authority|token|password|secret|raw[_-]?value|value[_-]?digest|transient[_-]?value)/i;
const forbiddenText = /(?:^\s*[#.][\w-]+|\/\/|\b(?:cdp|evaluate|javascript:|document\.querySelector|browser command|coordinates?)\b|(?:authorization\s*:\s*bearer|api[_ -]?key|access[_ -]?token|password|passcode)\s*[=:])/i;

function validateInput(input: GovernedSemanticActionInput): void {
  if (!isObject(input)) fail('invalid_schema', 'Governed action input must be an object.');
  rejectForbidden(input);
  requireKeys(input, ['semanticAction', 'semanticTarget', 'valueBindings', 'expectedEffect', 'verification']);
  requiredString(input.semanticAction); requiredString(input.semanticTarget);
  if (!Array.isArray(input.valueBindings) || input.valueBindings.length === 0) fail('invalid_schema', 'Action requires value bindings.');
  const ids = new Set<string>();
  for (const binding of input.valueBindings) {
    if (!isObject(binding)) fail('invalid_schema', 'Value binding is invalid.');
    requireKeys(binding, ['semanticInputId', 'valueDecisionId', 'valueDecisionRevision']);
    requiredString(binding.semanticInputId); requiredString(binding.valueDecisionId);
    if (!Number.isInteger(binding.valueDecisionRevision) || (binding.valueDecisionRevision as number) < 1 || ids.has(binding.semanticInputId as string)) fail('invalid_schema', 'Value bindings must be unique current revisions.');
    ids.add(binding.semanticInputId as string);
  }
  validateEffect(input.expectedEffect, ids);
  if (!isObject(input.verification) || input.verification.kind !== input.expectedEffect.kind || Object.keys(input.verification).length !== 1) fail('invalid_schema', 'Verification expectation must match expected effect.');
}
function validateEffect(effect: unknown, ids: ReadonlySet<string>): void {
  if (!isObject(effect) || typeof effect.kind !== 'string') fail('invalid_schema', 'Expected effect is invalid.');
  switch (effect.kind) {
    case 'field_value_equals':
      requireKeys(effect, ['kind', 'semanticTarget', 'expectedValueRef']); requiredString(effect.semanticTarget);
      if (!isObject(effect.expectedValueRef)) fail('invalid_schema', 'Expected value reference is invalid.');
      requireKeys(effect.expectedValueRef, ['semanticInputId', 'valueDecisionId', 'valueDecisionRevision']);
      if (!ids.has(requiredString(effect.expectedValueRef.semanticInputId))) fail('invalid_schema', 'Expected value reference must be a bound decision.');
      requiredString(effect.expectedValueRef.valueDecisionId); if (!Number.isInteger(effect.expectedValueRef.valueDecisionRevision)) fail('invalid_schema', 'Expected value revision is invalid.'); break;
    case 'navigation_matches': requireKeys(effect, ['kind', 'originDigest', 'pathPattern']); requiredString(effect.originDigest); requiredString(effect.pathPattern); break;
    case 'element_state_equals': requireKeys(effect, ['kind', 'semanticTarget', 'state']); requiredString(effect.semanticTarget); requiredString(effect.state); break;
    case 'object_status_equals': requireKeys(effect, ['kind', 'objectIdentity', 'status']); requiredString(effect.objectIdentity); requiredString(effect.status); break;
    default: fail('invalid_schema', 'Expected effect kind is invalid.');
  }
}
function validateContext(context: GovernedActionContext): void {
  for (const value of [context.taskId, context.actionId, context.runId, context.sourceRefreshId, context.browserSessionId]) requiredString(value);
  for (const value of [context.workspaceInventoryGeneration, context.browserGeneration]) if (!Number.isInteger(value) || value < 0) fail('invalid_schema', 'Governed action context generation is invalid.');
}
function rejectForbidden(value: unknown): void {
  if (typeof value === 'string') { if (forbiddenText.test(value)) fail('forbidden_model_field', 'Model input contains forbidden execution or sensitive material.'); return; }
  if (Array.isArray(value)) { value.forEach(rejectForbidden); return; }
  if (!isObject(value)) return;
  for (const [key, child] of Object.entries(value)) { if (forbiddenKey.test(key)) fail('forbidden_model_field', 'Model input contains a forbidden field.'); rejectForbidden(child); }
}
function requireKeys(value: Record<string, unknown>, keys: readonly string[]): void { if (Object.keys(value).length !== keys.length || keys.some(key => !(key in value))) fail('invalid_schema', 'Governed action input contains unsupported fields.'); }
function toBoundRef(record: ArtifactRecord): BoundDecisionRef { return Object.freeze({ artifactId: record.artifactId, revision: record.revision, semanticInputId: record.semanticInputId, actor: Object.freeze({ kind: record.actor.kind, actorId: record.actor.actorId }), sensitivity: record.sensitivity }); }
function toRuntimeRef(record: ArtifactRecord): RuntimeInputRef { return { kind: 'ephemeral_runtime_input', opaqueId: record.transientValueRef!, specName: record.semanticInputId }; }
function freezeContext(context: GovernedActionContext): Readonly<GovernedActionContext> { return Object.freeze({ ...context }); }
function freezeInput(input: GovernedSemanticActionInput): Readonly<GovernedSemanticActionInput> { return Object.freeze({ ...input, valueBindings: Object.freeze(input.valueBindings.map(value => Object.freeze({ ...value }))), expectedEffect: Object.freeze({ ...input.expectedEffect }), verification: Object.freeze({ ...input.verification }) }); }
function sameContext(a: GovernedActionContext, b: GovernedActionContext): boolean { return canonicalJson(a) === canonicalJson(b); }
function canonicalJson(value: unknown): string { if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`; if (isObject(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`; return JSON.stringify(value); }
function isObject(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
function requiredString(value: unknown): string { if (typeof value !== 'string' || !value.trim()) fail('invalid_schema', 'Required semantic field is invalid.'); return value; }
function fail(code: GovernedActionBindingError['code'], message: string): never { throw new GovernedActionBindingError(code, message); }
