import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import type { EphemeralRuntimeInputChannel } from '../authoring/ephemeralRuntimeInputChannel.js';
import { GovernanceGraph } from '../governance/graph.js';
import { GovernedActionBinder, type BoundGovernedAction, type GovernedActionContext, type GovernedSemanticActionInput, type ValueDecisionRef } from '../governance/actionBinder.js';
import { propagateStale } from '../governance/stalePropagation.js';
import { GovernedOperationLedger, type OperationLog } from '../logging/operationLog.js';
import { BrowserVerifier } from '../verification/browserVerifier.js';
import { ExpectedEffectVerifierRegistry } from '../verification/registry.js';
import type { BrowserSessionManager } from '../browser/browserSessionManager.js';
import type { BrowserDriver, BrowserTargetIdentity, PageObservation } from '../platform/browserDriver.js';
import { locateElement } from '../skill/locator.js';
import type { GovernedExecutionRuntime, ToolExecutionRequest, ToolExecutionResult } from '../tools/executionService.js';
import type { Tool } from '../tools/registry.js';
import type { ActionAttempt as LedgerActionAttempt, GovernedTerminalOutcome, VerificationEvidence as LedgerVerificationEvidence } from '../governance/lineage.js';
import { buildInputPlan, type InputPlanEntry, type InputPlanGenerator, type RedactedPlanningContext } from '../governance/inputPlan.js';
import { DeterministicDerivationRegistry } from '../governance/derivationRegistry.js';
import { GovernanceLineage } from '../governance/lineage.js';
import { ValueDecisionService, type ExplicitValueDecision, type ValueDecisionResult } from '../governance/valueDecisionService.js';
import { chooseExecutionMode, type ExecutionMode, type FallbackChoice } from '../governance/fallbackGuard.js';
import { refreshInventory } from '../workspace/inventory.js';
import type { InventoryResult, WorkspaceScope } from '../workspace/types.js';

export type TaskRuntimeState = 'open' | 'closing' | 'closed' | 'cancelled';
export type WorkspaceStatus =
  | { readonly kind: 'disabled'; readonly taskState: TaskRuntimeState }
  | { readonly kind: 'not_selected'; readonly taskState: TaskRuntimeState }
  | { readonly kind: 'ready' | 'valid_empty' | 'inventory_failed'; readonly taskState: TaskRuntimeState; readonly generation?: number; readonly reasonCode?: string; readonly hasGovernedState: boolean; readonly hasPendingOrStale: boolean; readonly controlInvalid: boolean };

export interface TaskGovernanceRuntimeDeps {
  readonly runtimeInputChannel?: EphemeralRuntimeInputChannel;
  readonly newTaskId?: () => string;
  readonly log?: OperationLog;
  readonly browserSession?: BrowserSessionManager;
  readonly browserDriver?: BrowserDriver;
  readonly inputPlanGenerator?: InputPlanGenerator;
  readonly derivationRegistry?: DeterministicDerivationRegistry;
  readonly planningConversation?: () => readonly string[];
  readonly planningPage?: () => Readonly<Record<string, unknown>> | undefined;
  readonly planningSkillConstraints?: () => readonly string[];
}

/** Kernel-owned, process-local lifecycle boundary for one governed task. */
export class TaskGovernanceRuntime {
  readonly taskId: string;
  readonly graph = new GovernanceGraph();
  readonly lineage = new GovernanceLineage();
  readonly rootAbortController = new AbortController();
  readonly decisions: ValueDecisionService;
  readonly binder: GovernedActionBinder;
  readonly ledger?: GovernedOperationLedger;
  private state: TaskRuntimeState = 'open';
  private scope?: WorkspaceScope;
  private inventory?: InventoryResult;
  private inputPlan: readonly InputPlanEntry[] = [];
  private controlInvalid = false;
  private operationEpoch = 0;
  private previousInventoryForDiff?: InventoryResult;
  private sourceRefs = new Map<string, { artifactId: string; revision: number; sourceRevision: string }>();
  private sourceRefreshId = 'refresh:not_started';
  private lastAttemptSequence = 0;
  private fallbackChoice?: FallbackChoice;
  private closedLegacyAllowed = false;
  /** Ephemeral post-handler verification values, consumed by exactly one verification attempt. */
  private verificationValues = new Map<string, string>();

  constructor(private readonly deps: TaskGovernanceRuntimeDeps = {}) {
    this.taskId = deps.newTaskId?.() ?? randomUUID();
    this.decisions = new ValueDecisionService(this.graph, this.taskId);
    this.binder = new GovernedActionBinder({ graph: this.graph, runtimeInputChannel: deps.runtimeInputChannel });
    this.ledger = deps.log ? new GovernedOperationLedger(deps.log, this.lineage) : undefined;
  }

  get signal(): AbortSignal { return this.rootAbortController.signal; }
  get taskState(): TaskRuntimeState { return this.state; }
  get workspaceScope(): WorkspaceScope | undefined { return this.scope; }
  get currentInventory(): InventoryResult | undefined { return this.inventory; }
  get currentInputPlan(): readonly InputPlanEntry[] { return this.inputPlan; }
  currentSourceArtifactRefs(): readonly { artifactId: string; revision: number }[] { return [...this.sourceRefs.values()].map(ref => ({ artifactId: ref.artifactId, revision: ref.revision })); }
  get hasUnresolvedOrPendingState(): boolean {
    return this.inputPlan.length > 0 || this.lineage.incompleteIntentIds().length > 0;
  }

  openWorkspace(scope: WorkspaceScope): WorkspaceStatus {
    this.assertOpen();
    if (scope.taskId !== this.taskId) throw new Error('Workspace scope task ID must match the current task.');
    this.scope = scope;
    this.inventory = undefined;
    this.previousInventoryForDiff = undefined;
    this.sourceRefs.clear();
    this.sourceRefreshId = 'refresh:not_started';
    this.inputPlan = [];
    this.fallbackChoice = undefined;
    return this.workspaceStatus();
  }

  workspaceStatus(): WorkspaceStatus {
    if (!this.scope) return { kind: 'not_selected', taskState: this.state };
    const state = this.governedState();
    if (!this.inventory) return { kind: 'ready', taskState: this.state, ...state };
    if (this.inventory.status === 'ready') return { kind: 'ready', taskState: this.state, generation: this.inventory.generation, ...state };
    if (this.inventory.status === 'valid_empty') return { kind: 'valid_empty', taskState: this.state, generation: this.inventory.generation, ...state };
    return { kind: 'inventory_failed', taskState: this.state, reasonCode: this.inventory.reasonCode, ...state };
  }

  async refreshWorkspace(signal?: AbortSignal): Promise<InventoryResult> {
    this.assertOpen();
    if (!this.scope) throw new Error('No workspace is selected.');
    const epoch = ++this.operationEpoch;
    const result = await refreshInventory(this.scope, this.inventory);
    if (!this.canPublish(epoch, signal)) throw new Error('Task is no longer current.');
    this.previousInventoryForDiff = this.inventory;
    this.inventory = result;
    if (result.status === 'ready' || result.status === 'valid_empty') {
      this.sourceRefreshId = `refresh:${this.taskId}:${result.generation}:${randomUUID()}`;
      this.applyInventoryDiff();
    } else this.controlInvalid = true;
    return result;
  }

  async buildOrRefreshInputPlan(candidate?: unknown, signal?: AbortSignal, goal?: string): Promise<readonly InputPlanEntry[]> {
    this.assertOpen();
    if (!this.scope || !this.inventory || (this.inventory.status !== 'ready' && this.inventory.status !== 'valid_empty')) {
      throw new Error('A readable workspace inventory is required before planning.');
    }
    const epoch = ++this.operationEpoch;
    const sources = await Promise.all(this.inventory.sources.map(async source => ({
      sourceId: source.sourceId,
      revision: source.revision,
      materialRole: source.materialRole,
      facts: redactSourceFacts(await readFile(source.canonicalPath, 'utf8')),
      contentRef: `workspace-source://${source.sourceId}@${source.revision}`,
    })));
    const context: RedactedPlanningContext = {
      taskId: this.taskId,
      sources,
      graph: this.graph,
      registeredDerivationRuleIds: this.deps.derivationRegistry?.ids(),
      conversation: this.deps.planningConversation?.() ?? [],
      currentPage: this.deps.planningPage?.(),
      skillConstraints: this.deps.planningSkillConstraints?.() ?? [],
      ...(goal ? { goal } : {}),
    };
    const proposed = candidate === undefined
      ? await this.deps.inputPlanGenerator?.generate(context, signal)
      : candidate;
    if (proposed === undefined) throw new Error('Input Plan generation is unavailable.');
    const plan = buildInputPlan(context, proposed);
    this.materializeResolvedInputs(plan);
    if (!this.canPublish(epoch, signal)) throw new Error('Task is no longer current.');
    this.inputPlan = plan;
    return this.inputPlan;
  }

  editProposal(input: { semanticInputId: string; expectedRevision: number; value: unknown }): ReturnType<ValueDecisionService['recordProposalRevision']> {
    this.assertOpen();
    const entry = this.inputPlan.find(candidate => candidate.semanticInputId === input.semanticInputId);
    if (!entry || entry.resolutionType !== 'proposal') throw new Error('Proposal edit requires a current proposal Input Plan entry.');
    const result = this.decisions.recordProposalRevision({ ...input, dependencies: entry.dependencyRefs, sensitivity: entry.sensitivity });
    if (result.ok) this.markInputStale(input.semanticInputId, result.record.revision);
    return result;
  }

  acceptProposalRevision(input: { semanticInputId: string; proposalRevision: number; expectedDecisionRevision: number }, actor: { kind: 'current_user'; actorId: string }): ValueDecisionResult {
    this.assertOpen();
    const proposal = this.graph.current(input.semanticInputId, 'proposal');
    if (!proposal || proposal.revision !== input.proposalRevision || proposal.status !== 'current') return { ok: false, reason: 'revision_conflict' };
    const result = this.decisions.recordExplicitUserDecision({ semanticInputId: input.semanticInputId, expectedRevision: input.expectedDecisionRevision, decision: 'accept', value: proposal.value, dependencies: [{ artifactId: proposal.artifactId, revision: proposal.revision, edgeKind: 'proposal_basis' }], sensitivity: proposal.sensitivity }, actor);
    if (result.ok) this.inputPlan = this.inputPlan.map(entry => entry.semanticInputId === input.semanticInputId ? Object.freeze({ ...entry, status: 'decided' as const, revision: result.record.revision }) : entry);
    return result;
  }

  recordValueDecisions(inputs: readonly ExplicitValueDecision[], actor: { kind: 'current_user'; actorId: string }): readonly ValueDecisionResult[] {
    this.assertOpen();
    const results = inputs.map(input => {
      const entry = this.inputPlan.find(candidate => candidate.semanticInputId === input.semanticInputId);
      if (this.inputPlan.length > 0 && (!entry || entry.revision !== input.expectedRevision)) return { ok: false, reason: 'revision_conflict' } as const;
      const result = this.decisions.recordExplicitUserDecision({
        ...input,
        dependencies: input.dependencies ?? entry?.dependencyRefs,
        sensitivity: input.sensitivity ?? entry?.sensitivity,
      }, actor);
      if (result.ok) {
        this.inputPlan = this.inputPlan.map(candidate => candidate.semanticInputId === input.semanticInputId
          ? Object.freeze({ ...candidate, status: 'decided' as const, revision: result.record.revision })
          : candidate);
      }
      return result;
    });
    return Object.freeze(results);
  }

  chooseExecutionMode(choice: FallbackChoice = this.fallbackChoice, workspaceEnabled = true): ExecutionMode {
    if (!workspaceEnabled) return chooseExecutionMode({ kind: 'disabled' });
    const status = this.workspaceStatus();
    if (status.kind === 'not_selected' || status.kind === 'disabled') return chooseExecutionMode({ kind: 'not_selected' });
    return chooseExecutionMode({
      kind: status.kind,
      hasGovernedState: status.hasGovernedState,
      hasPendingOrStale: status.hasPendingOrStale,
      controlInvalid: status.controlInvalid || this.state !== 'open',
    }, choice);
  }

  chooseFallback(): ExecutionMode {
    const mode = this.chooseExecutionMode('fallback', true);
    if (mode.kind === 'v0_8_visible_fallback') this.fallbackChoice = 'fallback';
    return mode;
  }

  invalidateControl(): void { this.controlInvalid = true; }

  /** Starts a human-approved recovery cycle. No prior grant is returned or reusable. */
  async beginRecoveryCycle(signal?: AbortSignal): Promise<WorkspaceStatus> {
    this.assertOpen();
    if (!this.controlInvalid) throw new Error('Recovery is not required.');
    this.fallbackChoice = undefined;
    const result = await this.refreshWorkspace(signal);
    if (result.status !== 'ready' && result.status !== 'valid_empty') throw new Error('Fresh recovery observation is unavailable.');
    this.applyInventoryDiff();
    // Exact decisions remain subject to normal current-revision validation during the new bind.
    // Browser target review, Gate, and confirmation are always reconstructed downstream.
    this.controlInvalid = false;
    return this.workspaceStatus();
  }

  governedActionForToolCall(toolName: string, rawArguments: string): GovernedSemanticActionInput | undefined {
    if (!this.scope) return undefined;
    let args: Record<string, unknown>;
    try { args = JSON.parse(rawArguments || '{}') as Record<string, unknown>; }
    catch { return undefined; }
    const semanticTarget = toolName === 'navigate_to' ? args.url : args.element_description ?? args.objectIdentity ?? args.productId ?? args.orderId;
    if (typeof semanticTarget !== 'string' || !semanticTarget.trim()) return undefined;
    const refs = this.inputPlan
      .filter(entry => entry.status === 'decided')
      .map(entry => this.graph.current(entry.semanticInputId, 'value_decision'))
      .filter((record): record is NonNullable<typeof record> => record !== undefined)
      .map(record => ({ semanticInputId: record.semanticInputId, valueDecisionId: record.artifactId, valueDecisionRevision: record.revision } satisfies ValueDecisionRef));
    const action = toolName === 'fill_field' ? 'fill' : toolName === 'click_element' ? 'click' : toolName === 'navigate_to' ? 'navigate' : toolName;
    if (toolName === 'fill_field') {
      if (refs.length !== 1) return undefined;
      return { semanticAction: action, semanticTarget, valueBindings: refs, expectedEffect: { kind: 'field_value_equals', semanticTarget, expectedValueRef: refs[0] }, verification: { kind: 'field_value_equals' } };
    }
    if (toolName === 'navigate_to') {
      if (refs.length === 0) return undefined;
      try {
        const url = new URL(semanticTarget);
        return { semanticAction: action, semanticTarget, valueBindings: refs, expectedEffect: { kind: 'navigation_matches', originDigest: createHash('sha256').update(url.origin).digest('hex'), pathPattern: url.pathname || '/' }, verification: { kind: 'navigation_matches' } };
      } catch { return undefined; }
    }
    return undefined;
  }

  createExecutionRuntime(workspaceEnabled: boolean): GovernedExecutionRuntime {
    if (!this.ledger) throw new Error('Governed execution requires an OperationLog.');
    const ledger = this.ledger;
    const registry = defaultVerifierRegistry();
    return {
      requiresSemanticContext: true,
      mode: () => {
        const selected = workspaceEnabled && this.scope !== undefined;
        if (!selected) return 'legacy';
        if (this.state !== 'open') return this.closedLegacyAllowed ? 'legacy' : 'blocked';
        const chosen = this.chooseExecutionMode(this.fallbackChoice, workspaceEnabled);
        if (chosen.kind === 'v0_8_visible_fallback' || chosen.kind === 'v0_8') return 'legacy';
        if (chosen.kind === 'blocked') return 'blocked';
        return 'governed';
      },
      refresh: async request => {
        if (request.signal?.aborted) return { ok: false, result: cancelled('user_interrupted') };
        try {
          const result = await this.refreshWorkspace(request.signal);
          return result.status === 'ready' || result.status === 'valid_empty'
            ? { ok: true }
            : { ok: false, result: unresolved(result.reasonCode) };
        } catch (error) {
          this.controlInvalid = true;
          return { ok: false, result: recovery(error instanceof Error ? error.message : 'workspace_refresh_failed') };
        }
      },
      propagateStale: async () => undefined,
      bind: async request => {
        if (!request.governedAction) throw new Error('governed_action_context_required');
        return this.binder.bindAction(request.governedAction, this.actionContext(request));
      },
      handlerArgs: (binding, tool, args, values) => {
        const resolved = governedHandlerArgs(binding, tool, args, values);
        const expectation = binding.input.expectedEffect;
        if (expectation.kind === 'field_value_equals') {
          const value = values.get(expectation.expectedValueRef.semanticInputId);
          if (value === undefined) throw new Error('governed_value_unavailable');
          this.verificationValues.set(binding.context.actionId, String(value));
        }
        return resolved;
      },
      revalidate: async (binding, request) => this.binder.revalidateExact(binding, this.actionContext(request)),
      verify: async ({ request, tool, binding, attempt }) => this.verifyAttempt(registry, request, tool, binding, attempt),
      lineage: (binding, targetReviewId, gateDecisionId, writeAuthorizationId) => ({
        taskId: this.taskId,
        semanticInputIds: binding.decisionRefs.map(ref => ref.semanticInputId),
        sourceRevisionIds: this.currentSourceRevisionIds(),
        artifactRefs: [...this.sourceRefs.values()].map(ref => ({ artifactId: ref.artifactId, revision: ref.revision })),
        valueDecisionRefs: binding.decisionRefs.map(ref => ({ artifactId: ref.artifactId, revision: ref.revision })),
        sourceRefreshId: this.sourceRefreshId,
        targetReviewId, gateDecisionId, writeAuthorizationId,
      }),
      appendActionIntent: input => ledger.appendActionIntent(input),
      stageComplete: (intent, attempt, evidence, outcome) => ledger.stageComplete(intent, attempt, evidence, outcome),
      appendStaged: staged => ledger.appendStaged(staged),
      invalidateControl: () => { this.controlInvalid = true; },
    };
  }

  close(kind: 'closed' | 'cancelled' = 'closed'): boolean {
    if (this.state !== 'open') return false;
    const retainedGovernedState = this.governedState().hasGovernedState || this.governedState().hasPendingOrStale;
    this.closedLegacyAllowed = this.fallbackChoice === 'fallback' && !retainedGovernedState;
    this.state = kind === 'cancelled' ? 'cancelled' : 'closing';
    ++this.operationEpoch;
    this.rootAbortController.abort();
    this.deps.runtimeInputChannel?.disposeAll();
    this.verificationValues.clear();
    this.controlInvalid = true;
    this.inputPlan = [];
    this.state = kind;
    return true;
  }

  private applyInventoryDiff(): void {
    if (!this.inventory || (this.inventory.status !== 'ready' && this.inventory.status !== 'valid_empty')) throw new Error('workspace_inventory_unavailable');
    const previous = this.previousInventoryForDiff && (this.previousInventoryForDiff.status === 'ready' || this.previousInventoryForDiff.status === 'valid_empty')
      ? new Map(this.previousInventoryForDiff.sources.map(source => [source.sourceId, source]))
      : new Map<string, never>();
    const current = new Map(this.inventory.sources.map(source => [source.sourceId, source]));
    const changed: { artifactId: string; revision: number }[] = [];
    for (const [sourceId, old] of previous) {
      const next = current.get(sourceId);
      if (!next || next.revision !== old.revision) {
        const ref = this.sourceRefs.get(sourceId);
        if (ref) changed.push({ artifactId: ref.artifactId, revision: ref.revision });
      }
    }
    for (const source of this.inventory.sources) {
      const existing = this.sourceRefs.get(source.sourceId);
      if (existing?.sourceRevision === source.revision) continue;
      const appended = this.graph.appendRevision({
        artifactId: `source-${source.sourceId}`, taskId: this.taskId, semanticInputId: `source:${source.sourceId}`,
        kind: 'source', actor: { kind: 'system', actorId: 'workspace-inventory' }, sensitivity: 'ordinary',
        sourceRevisions: [{ sourceId: source.sourceId, revision: source.revision }], valueDigest: source.contentHash,
      }, existing?.revision ?? 0);
      if (!appended.ok) throw new Error('source_revision_conflict');
      this.sourceRefs.set(source.sourceId, { artifactId: appended.record.artifactId, revision: appended.record.revision, sourceRevision: source.revision });
    }
    if (changed.length > 0) {
      const result = propagateStale(this.graph, changed);
      const staleIds = new Set(result.stale.map(ref => this.graph.get(ref)?.semanticInputId).filter((id): id is string => Boolean(id)));
      const staleDecisionIds = new Set<string>();
      for (const ref of result.stale) {
        const record = this.graph.get(ref);
        if (record?.kind === 'value_decision') staleDecisionIds.add(record.artifactId);
      }
      this.inputPlan = this.inputPlan.map(entry => staleIds.has(entry.semanticInputId) ? Object.freeze({ ...entry, status: 'stale' as const, revision: this.graph.current(entry.semanticInputId, 'value_decision')?.revision ?? entry.revision }) : entry);
      this.invalidateApprovalsForStaleArtifacts(staleDecisionIds);
    }
    this.previousInventoryForDiff = this.inventory;
  }

  private invalidateApprovalsForStaleArtifacts(staleDecisionIds: ReadonlySet<string>): void {
    if (staleDecisionIds.size === 0) return;
    // Pending target/write approvals are action-cycle local. Once their decision
    // dependency is stale, no grant may survive to a later execution attempt.
    this.controlInvalid = true;
  }

  private materializeResolvedInputs(plan: readonly InputPlanEntry[]): void {
    for (const entry of plan) {
      if (entry.status !== 'resolved') continue;
      const sourceDependencies = entry.sourceRefs.map(ref => {
        const source = this.sourceRefs.get(ref.sourceId);
        if (!source || source.sourceRevision !== ref.revision) throw new Error('Input Plan source is not current.');
        return { artifactId: source.artifactId, revision: source.revision, edgeKind: 'source_evidence' as const };
      });
      if (entry.resolutionType === 'extract') {
        const appended = this.graph.appendRevision({ artifactId: `fact-${entry.semanticInputId}`, taskId: this.taskId, semanticInputId: entry.semanticInputId, kind: 'fact', actor: { kind: 'system', actorId: 'input-plan-resolver' }, dependencies: sourceDependencies, sourceRevisions: entry.sourceRefs, sensitivity: entry.sensitivity, value: entry.semanticName }, this.graph.current(entry.semanticInputId, 'fact')?.revision ?? 0);
        if (!appended.ok) throw new Error('Fact materialization revision conflict.');
      } else if (entry.resolutionType === 'derive') {
        const inputs = entry.dependencyRefs.map(ref => this.graph.get(ref)).filter((record): record is NonNullable<typeof record> => Boolean(record));
        const ruleId = entry.derivationRuleId;
        if (!ruleId || !this.deps.derivationRegistry) throw new Error('Derived input requires a production deterministic derivation registry.');
        const value = this.deps.derivationRegistry.derive(ruleId, inputs);
        const dependencies = entry.dependencyRefs.map(ref => ({ ...ref, edgeKind: ref.edgeKind ?? (this.graph.get(ref)?.kind === 'fact' ? 'fact_input' : 'derivation_input') }));
        const appended = this.graph.appendRevision({ artifactId: `derived-${entry.semanticInputId}`, taskId: this.taskId, semanticInputId: entry.semanticInputId, kind: 'derived_value', actor: { kind: 'system', actorId: `derivation:${ruleId}` }, dependencies, sourceRevisions: entry.sourceRefs, sensitivity: entry.sensitivity, value }, this.graph.current(entry.semanticInputId, 'derived_value')?.revision ?? 0);
        if (!appended.ok) throw new Error('Derived value materialization revision conflict.');
      } else if (entry.resolutionType === 'proposal') {
        const appended = this.decisions.recordProposalRevision({ semanticInputId: entry.semanticInputId, expectedRevision: this.graph.current(entry.semanticInputId, 'proposal')?.revision ?? 0, value: entry.semanticName, dependencies: [...sourceDependencies, ...entry.dependencyRefs], sensitivity: entry.sensitivity });
        if (!appended.ok) throw new Error('Proposal materialization revision conflict.');
      }
    }
  }

  private markInputStale(semanticInputId: string, revision: number): void {
    this.inputPlan = this.inputPlan.map(entry => entry.semanticInputId === semanticInputId ? Object.freeze({ ...entry, status: 'stale' as const, revision }) : entry);
    const decision = this.graph.current(semanticInputId, 'value_decision');
    if (decision) this.graph.appendStatusRevision({ artifactId: decision.artifactId, revision: decision.revision }, 'stale');
  }

  private actionContext(request: ToolExecutionRequest): GovernedActionContext {
    if (!this.inventory || (this.inventory.status !== 'ready' && this.inventory.status !== 'valid_empty')) throw new Error('workspace_inventory_unavailable');
    const browser = this.deps.browserSession;
    return {
      taskId: this.taskId, actionId: request.actionId, runId: request.runId,
      workspaceInventoryGeneration: this.inventory.generation, sourceRefreshId: this.sourceRefreshId,
      browserSessionId: browser?.getSessionId() ?? 'non_browser', browserGeneration: browser?.getGeneration() ?? 0,
    };
  }

  private currentSourceRevisionIds(): string[] {
    if (!this.inventory || (this.inventory.status !== 'ready' && this.inventory.status !== 'valid_empty')) return [];
    return this.inventory.sources.map(source => `${source.sourceId}@${source.revision}`);
  }

  private async verifyAttempt(registry: ExpectedEffectVerifierRegistry, request: ToolExecutionRequest, tool: Tool<any>, binding: BoundGovernedAction, attempt: LedgerActionAttempt): Promise<{ evidence: LedgerVerificationEvidence; outcome: GovernedTerminalOutcome }> {
    if (attempt.transportStatus !== 'issued') throw new Error('issued_attempt_required');
    if (!this.deps.browserSession || !this.deps.browserDriver || !request.browserPermit) return indeterminate(attempt, 'verification_observer_unavailable');
    const sequence = ++this.lastAttemptSequence;
    const attemptedAt = new Date(Date.now() - 1).toISOString();
    const targetIdentity = request.targetReviewGrant ? grantTarget(request.targetReviewGrant) : syntheticTarget(binding);
    const verifier = new BrowserVerifier({
      registry,
      observer: {
        observeFresh: async () => {
          const page = await this.deps.browserSession!.observe(request.browserPermit!, request.signal);
          return {
            sequence: sequence + 1,
            observedAt: new Date().toISOString(),
            browserSessionId: this.deps.browserSession!.getSessionId(),
            browserGeneration: this.deps.browserSession!.getGeneration(),
            observationId: observationId(page),
            actualUrl: page.url,
            targetValues: Object.fromEntries(Object.entries(page.refs).flatMap(([ref, node]) => {
              const token = page.targets?.[ref]?.targetToken;
              return token && typeof node.value === 'string' ? [[token, node.value]] : [];
            })),
            elementStates: page.elementStates,
            objectStatuses: page.objectStatuses,
            controlState: 'valid',
          };
        },
        relocate: async expectation => this.relocate(expectation, request, targetIdentity),
      },
    });
    const expectedValue = this.verificationValues.get(attempt.actionId);
    const sensitiveValue = binding.decisionRefs.some(ref => ref.sensitivity === 'personal' || ref.sensitivity === 'secret');
    try {
      const result = await verifier.verify({ attemptId: attempt.attemptId, actionId: attempt.actionId, taskId: attempt.taskId, sequence, attemptedAt, targetIdentity, browserSessionId: binding.context.browserSessionId, browserGeneration: binding.context.browserGeneration, transportStatus: attempt.transportStatus, mayHaveChangedExternalState: attempt.mayHaveChangedExternalState }, binding.input.expectedEffect, comparisonFor(expectedValue, sensitiveValue));
      return toLedgerVerification(attempt, result);
    } finally {
      this.verificationValues.delete(attempt.actionId);
    }
  }

  private async relocate(expectation: import('../governance/actionBinder.js').ExpectedEffectSpec, request: ToolExecutionRequest, fallback: BrowserTargetIdentity): Promise<BrowserTargetIdentity | undefined> {
    if (expectation.kind === 'navigation_matches') return fallback;
    const permit = request.browserPermit;
    if (!permit || !this.deps.browserSession) return undefined;
    const page = await this.deps.browserSession.observe(permit, request.signal);
    const semanticTarget = 'semanticTarget' in expectation ? expectation.semanticTarget : undefined;
    if (!semanticTarget) return fallback;
    const location = await locateElement({ action: expectation.kind === 'field_value_equals' ? 'fill' : 'click', description: semanticTarget, pageHints: { url_pattern: '*' }, snapshot: { origin: page.origin ?? page.url, refs: { ...page.refs } } });
    return location.status === 'found' ? page.targets?.[location.element.ref] : undefined;
  }

  private governedState(): { hasGovernedState: boolean; hasPendingOrStale: boolean; controlInvalid: boolean } {
    const hasGovernedState = this.inputPlan.length > 0 || this.lineage.incompleteIntentIds().length > 0;
    const hasPendingOrStale = this.inputPlan.some(entry => entry.status === 'unresolved' || entry.status === 'stale') || this.lineage.incompleteIntentIds().length > 0;
    return { hasGovernedState, hasPendingOrStale, controlInvalid: this.controlInvalid };
  }

  private canPublish(epoch: number, signal?: AbortSignal): boolean {
    return this.state === 'open' && epoch === this.operationEpoch && !this.signal.aborted && !signal?.aborted;
  }

  private assertOpen(): void {
    if (this.state !== 'open' || this.signal.aborted) throw new Error('Task is no longer open.');
  }
}

function redactSourceFacts(content: string): readonly string[] {
  const secret = /(?:authorization\s*:\s*bearer|\b(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|session[_ -]?token|password|passcode|otp)\s*[=:]|-----begin [a-z ]*private key-----)/i;
  return Object.freeze(content.split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(0, 100).map(line => secret.test(line) ? '[REDACTED SENSITIVE SOURCE FACT]' : line.slice(0, 500)));
}

function defaultVerifierRegistry(): ExpectedEffectVerifierRegistry {
  const registry = new ExpectedEffectVerifierRegistry();
  for (const kind of ['field_value_equals', 'navigation_matches', 'element_state_equals', 'object_status_equals'] as const) registry.register({ kind });
  return registry;
}

function governedHandlerArgs(binding: BoundGovernedAction, tool: Tool<any>, args: unknown, values: ReadonlyMap<string, unknown>): unknown {
  if (!args || typeof args !== 'object') return args;
  const output = { ...(args as Record<string, unknown>) };
  if (tool.name === 'fill_field') {
    const expected = binding.input.expectedEffect;
    const semanticInputId = expected.kind === 'field_value_equals' ? expected.expectedValueRef.semanticInputId : binding.decisionRefs[0]?.semanticInputId;
    if (!semanticInputId || !values.has(semanticInputId)) throw new Error('governed_value_unavailable');
    delete output.runtime_input; delete output.runtime_input_name;
    output.value = values.get(semanticInputId);
  }
  return output;
}

function comparisonFor(expectedValue: string | undefined, sensitiveValue = false) {
  return { compare: async (expectation: import('../verification/types.js').ExpectedEffect, target: BrowserTargetIdentity, observation: import('../verification/types.js').FreshBrowserObservation) => {
    if (expectation.kind === 'navigation_matches') {
      let matches = false;
      try {
        const actual = new URL(observation.actualUrl);
        matches = createHash('sha256').update(actual.origin).digest('hex') === expectation.originDigest && pathMatches(actual.pathname, expectation.pathPattern);
      } catch { return { verdict: 'indeterminate' as const, reasonCode: 'actual_url_unavailable' }; }
      return { verdict: matches ? 'satisfied' as const : 'not_satisfied' as const, reasonCode: matches ? 'navigation_observed' : 'external_state_not_achieved', actualDigest: createHash('sha256').update(observation.actualUrl).digest('hex') };
    }
    if (expectation.kind === 'field_value_equals') {
      if (expectedValue === undefined) return { verdict: 'indeterminate' as const, reasonCode: 'expected_value_unavailable' };
      const actual = observation.targetValues?.[target.targetToken];
      if (actual === undefined) return { verdict: 'indeterminate' as const, reasonCode: 'field_value_unobservable' };
      const matches = actual === expectedValue;
      return { verdict: matches ? 'satisfied' as const : 'not_satisfied' as const, reasonCode: matches ? 'field_value_observed' : 'external_state_not_achieved', ...(sensitiveValue ? { actualEvidence: matches ? 'same' as const : 'different' as const } : { actualDigest: createHash('sha256').update(actual).digest('hex') }) };
    }
    if (expectation.kind === 'element_state_equals') {
      const actual = observation.elementStates?.[target.targetToken];
      if (actual === undefined) return { verdict: 'indeterminate' as const, reasonCode: 'element_state_unobservable' };
      return { verdict: actual === expectation.state ? 'satisfied' as const : 'not_satisfied' as const, reasonCode: actual === expectation.state ? 'element_state_observed' : 'external_state_not_achieved', actualDigest: createHash('sha256').update(actual).digest('hex') };
    }
    if (expectation.kind === 'object_status_equals') {
      const actual = observation.objectStatuses?.[expectation.objectIdentity];
      if (actual === undefined) return { verdict: 'indeterminate' as const, reasonCode: 'object_status_unobservable' };
      return { verdict: actual === expectation.status ? 'satisfied' as const : 'not_satisfied' as const, reasonCode: actual === expectation.status ? 'object_status_observed' : 'external_state_not_achieved', actualDigest: createHash('sha256').update(actual).digest('hex') };
    }
    return { verdict: 'indeterminate' as const, reasonCode: 'semantic_comparator_unavailable' };
  } };
}

function pathMatches(actual: string, pattern: string): boolean {
  const escaped = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${escaped}$`).test(actual);
}

function grantTarget(grant: import('../authoring/targetReviewCoordinator.js').TargetReviewGrant): BrowserTargetIdentity {
  return { observationId: grant.observationId, documentGeneration: grant.documentGeneration, nodeIdentity: grant.nodeIdentity, targetToken: grant.targetToken, semanticFingerprint: grant.semanticFingerprint, pageDigest: grant.pageDigest };
}
function syntheticTarget(binding: BoundGovernedAction): BrowserTargetIdentity {
  return { observationId: binding.context.sourceRefreshId, documentGeneration: String(binding.context.browserGeneration), nodeIdentity: binding.input.semanticTarget, targetToken: binding.input.semanticAction, semanticFingerprint: binding.input.semanticTarget, pageDigest: binding.input.expectedEffect.kind === 'navigation_matches' ? binding.input.expectedEffect.pathPattern : binding.input.semanticTarget };
}
function observationId(page: PageObservation): string { return Object.values(page.targets ?? {})[0]?.observationId ?? createHash('sha256').update(page.url).digest('hex'); }
function unresolved(reason: string): ToolExecutionResult { return { status: 'unresolved', reason, semanticInputIds: [], content: reason }; }
function cancelled(reason: string): ToolExecutionResult { return { status: 'cancelled', reason, content: reason }; }
function recovery(detail: string): ToolExecutionResult { return { status: 'recovery_required', reason: 'control_state_invalid', detail, content: detail }; }
function indeterminate(attempt: LedgerActionAttempt, reasonCode: string): { evidence: LedgerVerificationEvidence; outcome: GovernedTerminalOutcome } {
  const evidence = { recordType: 'verification_evidence' as const, evidenceId: randomUUID(), intentId: attempt.intentId, attemptId: attempt.attemptId, actionId: attempt.actionId, taskId: attempt.taskId, verdict: 'indeterminate' as const, reasonCode };
  return { evidence, outcome: { status: 'unknown', actionId: attempt.actionId, reasonCode } };
}
function toLedgerVerification(attempt: LedgerActionAttempt, result: import('../verification/types.js').VerificationResult): { evidence: LedgerVerificationEvidence; outcome: GovernedTerminalOutcome } {
  if (result.outcome.status === 'recovery_required') return { evidence: { recordType: 'verification_evidence', evidenceId: result.evidence.evidenceId, intentId: attempt.intentId, attemptId: attempt.attemptId, actionId: attempt.actionId, taskId: attempt.taskId, verdict: 'transport_unknown', reasonCode: result.outcome.detail }, outcome: { status: 'recovery_required', actionId: attempt.actionId, evidenceId: result.evidence.evidenceId, reasonCode: result.outcome.reason, detail: result.outcome.detail } };
  const evidence: LedgerVerificationEvidence = { recordType: 'verification_evidence', evidenceId: result.evidence.evidenceId, intentId: attempt.intentId, attemptId: attempt.attemptId, actionId: attempt.actionId, taskId: attempt.taskId, verdict: result.evidence.verdict, reasonCode: result.evidence.reasonCode, ...('expectedDigest' in result.evidence && result.evidence.expectedDigest ? { expectedDigest: result.evidence.expectedDigest } : {}), ...('actualDigest' in result.evidence && result.evidence.actualDigest ? { actualDigest: result.evidence.actualDigest } : {}) };
  const outcome: GovernedTerminalOutcome = result.outcome.status === 'success' ? { status: 'success', actionId: attempt.actionId, evidenceId: evidence.evidenceId } : result.outcome.status === 'failure' ? { status: 'failure', actionId: attempt.actionId, evidenceId: evidence.evidenceId, reasonCode: result.outcome.reason } : { status: 'unknown', actionId: attempt.actionId, reasonCode: result.outcome.reason };
  return { evidence, outcome };
}
