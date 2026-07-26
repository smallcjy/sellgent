import { randomUUID } from 'node:crypto';
import type { EphemeralRuntimeInputChannel } from '../authoring/ephemeralRuntimeInputChannel.js';
import { GovernanceGraph } from '../governance/graph.js';
import { buildInputPlan, type InputPlanEntry, type RedactedPlanningContext } from '../governance/inputPlan.js';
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
}

/** Kernel-owned, process-local lifecycle boundary for one governed task. */
export class TaskGovernanceRuntime {
  readonly taskId: string;
  readonly graph = new GovernanceGraph();
  readonly lineage = new GovernanceLineage();
  readonly rootAbortController = new AbortController();
  readonly decisions: ValueDecisionService;
  private state: TaskRuntimeState = 'open';
  private scope?: WorkspaceScope;
  private inventory?: InventoryResult;
  private inputPlan: readonly InputPlanEntry[] = [];
  private controlInvalid = false;
  private operationEpoch = 0;

  constructor(private readonly deps: TaskGovernanceRuntimeDeps = {}) {
    this.taskId = deps.newTaskId?.() ?? randomUUID();
    this.decisions = new ValueDecisionService(this.graph, this.taskId);
  }

  get signal(): AbortSignal { return this.rootAbortController.signal; }
  get taskState(): TaskRuntimeState { return this.state; }
  get workspaceScope(): WorkspaceScope | undefined { return this.scope; }
  get currentInventory(): InventoryResult | undefined { return this.inventory; }
  get currentInputPlan(): readonly InputPlanEntry[] { return this.inputPlan; }
  get hasUnresolvedOrPendingState(): boolean {
    return this.inputPlan.some(entry => entry.status === 'unresolved' || entry.status === 'stale')
      || this.lineage.incompleteIntentIds().length > 0;
  }

  openWorkspace(scope: WorkspaceScope): WorkspaceStatus {
    this.assertOpen();
    if (scope.taskId !== this.taskId) throw new Error('Workspace scope task ID must match the current task.');
    this.scope = scope;
    this.inventory = undefined;
    this.inputPlan = [];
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
    this.inventory = result;
    if (result.status !== 'ready' && result.status !== 'valid_empty') this.controlInvalid = false;
    return result;
  }

  buildOrRefreshInputPlan(candidate: unknown): readonly InputPlanEntry[] {
    this.assertOpen();
    if (!this.scope || !this.inventory || (this.inventory.status !== 'ready' && this.inventory.status !== 'valid_empty')) {
      throw new Error('A readable workspace inventory is required before planning.');
    }
    const context: RedactedPlanningContext = {
      taskId: this.taskId,
      sources: this.inventory.sources.map(source => ({ sourceId: source.sourceId, revision: source.revision })),
      graph: this.graph,
    };
    this.inputPlan = buildInputPlan(context, candidate);
    return this.inputPlan;
  }

  recordValueDecisions(inputs: readonly ExplicitValueDecision[], actor: { kind: 'current_user'; actorId: string }): readonly ValueDecisionResult[] {
    this.assertOpen();
    const results = inputs.map(input => this.decisions.recordExplicitUserDecision(input, actor));
    return Object.freeze(results);
  }

  chooseExecutionMode(choice?: FallbackChoice, workspaceEnabled = true): ExecutionMode {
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

  invalidateControl(): void { this.controlInvalid = true; }

  close(kind: 'closed' | 'cancelled' = 'closed'): boolean {
    if (this.state !== 'open') return false;
    this.state = kind === 'cancelled' ? 'cancelled' : 'closing';
    ++this.operationEpoch;
    this.rootAbortController.abort();
    this.deps.runtimeInputChannel?.disposeAll();
    this.controlInvalid = true;
    this.inputPlan = [];
    this.state = kind;
    return true;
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
