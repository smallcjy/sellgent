import type { ChannelOutcome, VerifiedChannelOutcome } from '../channel/channel.js';
import type {
  DurableActionPlan,
  DurablePlannedAction,
} from '../durable/actionPlan.js';
import {
  isTaskEvidenceBrowserCommand,
  type TaskEvidenceInput,
} from '../durable/completionState.js';
import { renderVerdict } from '../gate/judge.js';
import type {
  PreparedWriteAction,
  WriteRecoveryIntent,
} from '../gate/gate.js';
import type { ApprovalReference } from '../gate/credential.js';
import {
  capabilityForTool,
  type ActiveCapabilitySet,
  type CapabilityManager,
} from '../memory/capability/manager.js';
import type { EvidencePack } from '../memory/retrieval/evidencePack.js';
import type {
  CommitActionResult,
  DurableAction,
  DurableTrajectory,
} from '../session/sessionStore.js';
import {
  BrowserExecutor,
  renderResult,
  type BrowserCommandResult,
} from './browserExecution.js';
import type { CapabilityExecutor } from './capabilityExecution.js';
import type { EvidenceLifecycle } from './evidenceLifecycle.js';
import type { KnowledgeToolExecutor } from './knowledgeExecution.js';
import { renderScrollEffect } from '../perception/scrollEffect.js';

export type Trajectory = DurableTrajectory;

export type ToolCheckpointResult = {
  content: string;
  evidencePack?: EvidencePack;
  taskEvidence?: TaskEvidenceInput;
  synthetic?: boolean;
  action?: CommitActionResult;
};

type ToolLifecycle = {
  started(action: DurablePlannedAction, round: number): Promise<void>;
  actionPrepared(
    action: DurablePlannedAction,
    round: number,
    intent: WriteRecoveryIntent,
  ): Promise<PreparedWriteAction>;
  actionAuthorized(actionId: string, requestId: string): Promise<ApprovalReference>;
  actionApprovalSettled(): void;
  actionDispatching(actionId: string): Promise<void>;
  completed(
    action: DurablePlannedAction,
    round: number,
    result: ToolCheckpointResult,
  ): Promise<void>;
};

type RecordOperation = (
  parsed: { command: string[]; purpose: string },
  outcome: ChannelOutcome | VerifiedChannelOutcome,
  instruction: string,
  knowledgeUsed: readonly string[],
  action?: { runId: string; actionId: string },
) => Promise<boolean>;

interface ToolDispatchUI {
  onNotice(message: string, kind?: 'warning' | 'error' | 'info'): void;
}

interface ToolDispatcherDeps {
  capabilityManager: CapabilityManager;
  capabilityExecutor: CapabilityExecutor;
  browser: BrowserExecutor;
  knowledge: KnowledgeToolExecutor;
  evidence: EvidenceLifecycle;
  captureRouteArrival: boolean;
  ui: ToolDispatchUI;
  record: RecordOperation;
  lifecycle: ToolLifecycle;
}

export type DispatchResult =
  | { kind: 'continue' }
  | { kind: 'stop'; outcome: 'done' | 'blocked'; summary: string };

/**
 * 只消费已经原子持久化的规范化计划，并在结果进入 Session 前提交 durable checkpoint。
 * 波次与工具参数均由计划冻结；本层不会重新解析或保留模型原始参数中的局部合法调用。
 */
export class ToolDispatcher {
  constructor(private readonly deps: ToolDispatcherDeps) {}

  /**
   * 分发一个 actions 计划中尚未完成的调用，并累计可用于 route 学习的语义轨迹。
   */
  async dispatch(
    plan: Extract<DurableActionPlan, { kind: 'actions' }>,
    completedCallIds: ReadonlySet<string>,
    capabilities: ActiveCapabilitySet,
    trajectory: Trajectory,
    instruction: string,
    runId: string,
    round: number,
    signal?: AbortSignal,
  ): Promise<DispatchResult> {
    const actions = new Map(plan.actions.map((action) => [action.callId, action]));
    for (const wave of plan.waves) {
      const pending = wave
        .filter((callId) => !completedCallIds.has(callId))
        .map((callId) => actions.get(callId)!);
      if (pending.length === 0) continue;
      if (pending.length > 1) {
        for (const action of pending) {
          if (action.invocation.kind !== 'browser') {
            throw new Error(`Parallel plan action ${action.callId} is not a browser observation.`);
          }
          trajectory.steps.push(action.invocation.purpose);
        }
        await this.deps.browser.executeParallelReads(
          pending,
          runId,
          round,
          {
            started: (action) => this.deps.lifecycle.started(action, round),
            completed: async ({ action, command, purpose, outcome }) => {
              this.deps.capabilityManager.observe(command, outcome);
              await this.deps.record(
                { command, purpose },
                outcome,
                instruction,
                trajectory.knowledgeUsed,
              );
              await this.complete(action, round, {
                content: outcome.kind === 'refused'
                  ? outcome.message
                  : renderResult(outcome.result),
              });
            },
          },
          signal,
        );
        continue;
      }

      const stop = await this.executeOne(
        pending[0]!,
        capabilities,
        trajectory,
        instruction,
        runId,
        round,
        signal,
      );
      if (stop) return stop;
    }
    return { kind: 'continue' };
  }

  private async executeOne(
    action: DurablePlannedAction,
    capabilities: ActiveCapabilitySet,
    trajectory: Trajectory,
    instruction: string,
    runId: string,
    round: number,
    signal?: AbortSignal,
  ): Promise<Extract<DispatchResult, { kind: 'stop' }> | undefined> {
    await this.deps.lifecycle.started(action, round);
    const invocation = action.invocation;

    if (invocation.kind === 'capability') {
      const capability = await this.deps.capabilityExecutor.execute(
        invocation,
        capabilities,
        signal,
      );
      if (capability.kind === 'rejected' || capability.kind === 'not_capability') {
        await this.complete(action, round, {
          content: capability.kind === 'rejected'
            ? capability.content
            : 'The persisted page capability is no longer disclosed.',
          synthetic: true,
        });
        return undefined;
      }
      trajectory.steps.push(capability.purpose);
      trajectory.writes += capability.writes;
      await this.deps.record(
        { command: capability.command, purpose: capability.purpose },
        capability.outcome,
        instruction,
        trajectory.knowledgeUsed,
      );
      await this.complete(action, round, { content: capability.content });
      return undefined;
    }

    if (invocation.kind === 'knowledge') {
      const result = await this.deps.knowledge.load(invocation.name);
      addKnowledgeUsed(trajectory, result.knowledgeNames);
      await this.complete(action, round, { content: result.content });
      return undefined;
    }

    if (invocation.kind === 'retrieve_evidence') {
      const result = await this.deps.knowledge.retrieve(
        invocation.query,
        instruction,
        runId,
        round,
        signal,
      );
      addKnowledgeUsed(trajectory, result.knowledgeNames);
      if (result.pack) this.deps.evidence.register(action.callId, result.pack);
      await this.complete(action, round, {
        content: result.content,
        ...(result.pack ? { evidencePack: result.pack } : {}),
      });
      return undefined;
    }

    trajectory.steps.push(invocation.purpose);
    let preparedAction: PreparedWriteAction | undefined;
    const executed = await this.deps.browser.execute(
      invocation.command,
      invocation.purpose,
      this.deps.captureRouteArrival,
      runId,
      round,
      signal,
      {
        intentPrepared: async (intent) => {
          preparedAction = await this.deps.lifecycle.actionPrepared(action, round, intent);
          return preparedAction;
        },
        approvalGranted: async () => {
          if (preparedAction?.kind !== 'prepared' || !preparedAction.requestId) {
            throw new Error('A human-approved browser write has no durable approval request.');
          }
          return this.deps.lifecycle.actionAuthorized(
            preparedAction.actionId,
            preparedAction.requestId,
          );
        },
        approvalSettled: () => this.deps.lifecycle.actionApprovalSettled(),
        dispatchStarted: async () => {
          if (preparedAction?.kind !== 'prepared') {
            throw new Error('A browser write entered dispatch without a durable action.');
          }
          await this.deps.lifecycle.actionDispatching(preparedAction.actionId);
        },
      },
    );
    return this.completeBrowserCommand({
      action,
      round,
      command: invocation.command,
      purpose: invocation.purpose,
      executed,
      trajectory,
      instruction,
      runId,
      signal,
      ...(preparedAction ? { actionId: preparedAction.actionId } : {}),
    });
  }

  /** 恢复已授权、未 dispatch 的浏览器 Action；不会增加逻辑 tool attempt。 */
  async resumeAuthorizedBrowserAction(
    planned: DurablePlannedAction,
    durableAction: DurableAction,
    trajectory: Trajectory,
    instruction: string,
    runId: string,
    round: number,
    signal?: AbortSignal,
  ): Promise<DispatchResult> {
    if (planned.invocation.kind !== 'browser') {
      await this.complete(planned, round, {
        content: 'The authorized write is not bound to a browser invocation.',
        synthetic: true,
        action: {
          actionId: durableAction.id,
          status: 'cancelled',
          auditRecorded: false,
          summary: 'The authorized write payload could not be reconstructed.',
        },
      });
      return { kind: 'continue' };
    }

    trajectory.steps.push(planned.invocation.purpose);
    const executed = await this.deps.browser.executeAuthorized(
      durableAction,
      planned.invocation.command,
      planned.invocation.purpose,
      this.deps.captureRouteArrival,
      runId,
      round,
      signal,
      {
        dispatchStarted: () => this.deps.lifecycle.actionDispatching(durableAction.id),
      },
    );
    const stop = await this.completeBrowserCommand({
      action: planned,
      round,
      command: executed.command,
      purpose: planned.invocation.purpose,
      executed,
      trajectory,
      instruction,
      runId,
      signal,
      actionId: durableAction.id,
    });
    return stop ?? { kind: 'continue' };
  }

  /** 统一普通执行和 authorized 恢复的审计、Action 收敛与工具结果提交。 */
  private async completeBrowserCommand(input: {
    action: DurablePlannedAction;
    round: number;
    command: string[];
    purpose: string;
    executed: BrowserCommandResult;
    trajectory: Trajectory;
    instruction: string;
    runId: string;
    signal?: AbortSignal;
    actionId?: string;
  }): Promise<Extract<DispatchResult, { kind: 'stop' }> | undefined> {
    input.trajectory.writes += input.executed.writes;
    applyArrival(input.trajectory, input.executed.arrival);
    this.deps.capabilityManager.observe(input.command, input.executed.outcome);
    const verdict = verificationOf(input.executed.outcome);
    const auditRecorded = await this.deps.record(
      { command: input.command, purpose: input.purpose },
      input.executed.outcome,
      input.instruction,
      input.trajectory.knowledgeUsed,
      input.actionId ? { runId: input.runId, actionId: input.actionId } : undefined,
    );
    const action = input.actionId
      ? actionResult(input.actionId, input.executed.outcome, verdict, auditRecorded)
      : undefined;
    const content = action?.status === 'recovery_required'
      ? action.summary
      : input.executed.outcome.kind === 'refused'
        ? input.executed.outcome.message
        : [
            renderResult(input.executed.outcome.result),
            verdict ? renderVerdict(verdict) : '',
            input.executed.scrollEffect
              ? renderScrollEffect(input.executed.scrollEffect)
              : '',
          ].filter(Boolean).join('\n\n');
    const taskEvidence = await this.taskEvidenceForBrowserResult(
      input.command,
      input.executed,
      action,
      input.signal,
    );
    await this.complete(input.action, input.round, {
      content,
      ...(action ? { action } : {}),
      ...(taskEvidence ? { taskEvidence } : {}),
    });
    if (action?.status === 'recovery_required') {
      this.deps.ui.onNotice(action.summary, 'warning');
      return { kind: 'stop', outcome: 'blocked', summary: action.summary };
    }
    if (verdict?.ok === false && verdict.failure === 'intent') {
      this.deps.ui.onNotice(
        `The page did not end up as approved: ${verdict.observed}.`,
        'warning',
      );
    }
    return undefined;
  }

  private async taskEvidenceForBrowserResult(
    command: string[],
    executed: BrowserCommandResult,
    action: CommitActionResult | undefined,
    signal?: AbortSignal,
  ): Promise<TaskEvidenceInput | undefined> {
    const verifiedAction = action?.status === 'verified' && action.auditRecorded;
    const verifiedObservation = !action
      && isTaskEvidenceBrowserCommand(command)
      && executed.outcome.kind === 'ran'
      && executed.outcome.result.exitCode === 0;
    if (!verifiedAction && !verifiedObservation) return undefined;

    const boundary = await this.deps.browser.captureTaskEvidenceBoundary(signal);
    if (!boundary) return undefined;
    return verifiedAction
      ? { kind: 'verified_action', actionId: action.actionId, ...boundary }
      : { kind: 'browser_observation', command: [...command], ...boundary };
  }

  private async complete(
    action: DurablePlannedAction,
    round: number,
    result: ToolCheckpointResult,
  ): Promise<void> {
    await this.deps.lifecycle.completed(action, round, result);
  }
}

export type ToolRecoveryDecision =
  | { kind: 'retry' }
  | { kind: 'complete'; content: string }
  | { kind: 'block'; message: string };

/** 根据持久化四轴契约决定 pending Action 是否允许在新进程中执行。 */
export function decideToolRecovery(
  action: DurablePlannedAction,
  attempted: boolean,
  current: ActiveCapabilitySet,
): ToolRecoveryDecision {
  if (action.contract.risk === 'deny') {
    return { kind: 'block', message: 'A denied tool appeared in a persisted executable plan.' };
  }
  if (action.contract.risk === 'gated_write') {
    return {
      kind: 'complete',
      content: 'This interrupted write had no Durable Action and therefore did not enter dispatch. Its old page reference was discarded; inspect the live page and replan.',
    };
  }

  if (action.invocation.kind === 'browser') {
    if (action.invocation.command.some((part) => /^@?e\d+$/.test(part.trim()))) {
      return {
        kind: 'complete',
        content: 'This read was not replayed because its browser element reference expired during restart. Use the current live snapshot and replan.',
      };
    }
  }

  if (action.invocation.kind === 'capability') {
    const capability = capabilityForTool(action.toolName, current.capabilities);
    if (
      capability
      && capability.id === action.invocation.capabilityId
      && capability.fingerprint === action.invocation.fingerprint
    ) {
      return { kind: 'retry' };
    }
    return {
      kind: 'complete',
      content:
        'This read-only page capability was not replayed because its page activation or '
        + 'artifact fingerprint changed after restart. Inspect the current page and replan.',
    };
  }

  if (!attempted || action.contract.idempotency === 'idempotent') return { kind: 'retry' };
  return {
    kind: 'complete',
    content:
      `The interrupted ${action.toolName} action was not replayed because its idempotency is `
      + `${action.contract.idempotency}. Inspect the recovered external state and replan.`,
  };
}

function addKnowledgeUsed(trajectory: Trajectory, names: readonly string[]): void {
  for (const name of names) {
    if (!trajectory.knowledgeUsed.includes(name)) trajectory.knowledgeUsed.push(name);
  }
}

function applyArrival(
  trajectory: Trajectory,
  arrival: { snapshot: string; url: string } | undefined,
): void {
  if (!arrival) return;
  trajectory.snapshotBeforeLastWrite = arrival.snapshot;
  trajectory.urlBeforeLastWrite = arrival.url;
}

function verificationOf(
  outcome: ChannelOutcome | VerifiedChannelOutcome,
) {
  return outcome.kind === 'ran' && 'verdict' in outcome
    ? outcome.verdict
    : undefined;
}

function actionResult(
  actionId: string,
  outcome: ChannelOutcome | VerifiedChannelOutcome,
  verdict: ReturnType<typeof verificationOf>,
  auditRecorded: boolean,
): CommitActionResult {
  if (outcome.kind === 'refused') {
    return {
      actionId,
      status: 'cancelled',
      auditRecorded,
      summary: 'The browser write was cancelled before execution.',
    };
  }
  if (!auditRecorded) {
    return {
      actionId,
      status: 'recovery_required',
      auditRecorded: false,
      summary: 'The browser write may have run, but its durable audit record could not be committed.',
    };
  }
  if (!verdict) {
    return {
      actionId,
      status: 'recovery_required',
      auditRecorded: true,
      summary: 'The browser write ran, but no external verification result was available.',
    };
  }
  return {
    actionId,
    status: verdict.ok ? 'verified' : 'failed',
    auditRecorded: true,
    summary: verdict.ok
      ? 'The browser write was externally verified.'
      : 'The browser write failed external verification.',
  };
}
