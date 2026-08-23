import { createHash } from 'node:crypto';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions';
import type { LlmClient } from '../../runtime/llm/types.js';
import type { Session } from '../session/session.js';
import type { SessionStore } from '../session/sessionStore.js';
import {
  durableEffectContract,
  durableFactDigest,
} from '../durable/effectContract.js';
import {
  durableActionId,
  exhaustedRunBudget,
  pendingSideEffectActionIds,
  RunBudgetExceededError,
  RunCheckpointError,
  type DurableAction,
  type DurableActionInterruptionReason,
  type DurableModelRound,
  type DurableRun,
  type DurableRunBudgetLimits,
  type DurableFailureCode,
  type DurableRunResolution,
  type KernelTerminalResolution,
  type RecoveryObservationInput,
  type RunCapabilityBinding,
  type RunClaim,
  type RunStore,
} from '../durable/run.js';
import {
  ChannelExecutionError,
  type Channel,
} from '../channel/channel.js';
import type { Perception } from '../perception/perception.js';
import type { OperationLog } from '../../runtime/logging/operationLog.js';
import type { Gate, WriteRecoveryIntent } from '../gate/gate.js';
import { isAbortError } from '../../runtime/interrupt.js';
import { CAPABILITY_REGISTRY } from './tools.js';
import {
  capabilityForId,
  CapabilityManager,
  type ActiveCapabilitySet,
} from '../capability/host/manager.js';
import { CapabilityRuntime } from '../capability/host/runtime.js';
import { debugLog } from '../../runtime/logging/debug.js';
import type { MemoryPort } from '../memory/port.js';
import { EvidenceLifecycle } from './evidenceLifecycle.js';
import { KnowledgeToolExecutor } from './knowledgeExecution.js';
import { BrowserExecutor } from './browserExecution.js';
import { BrowserEffectReconciler } from './browserEffectReconciler.js';
import { CapabilityExecutor } from './capabilityExecution.js';
import {
  decideToolRecovery,
  ToolDispatcher,
  type ToolCheckpointResult,
  type Trajectory,
} from './toolDispatch.js';
import { OperationRecorder } from './operationRecorder.js';
import { RoundContext } from './roundContext.js';
import { ActionAudit } from '../durable/actionAudit.js';
import { capabilityPurpose, parseBrowserCall } from './toolProtocol.js';
import {
  ActionRecovery,
  ActionRecoveryCheckpointError,
  type ActionRecoveryResult,
} from '../durable/actionRecovery.js';
import { CompletionGate } from '../durable/completionGate.js';
import { BrowserCompletionRevalidator } from './completionRevalidation.js';
import {
  durableDuplicateReadCallIds,
  durableProgressPrompt,
} from '../durable/progressState.js';
import { compileActionPlan } from './actionPlan.js';
import { outcomeUnknownResolution } from '../durable/runResolution.js';
import { completionEffectFrontier } from '../durable/completionFrontier.js';

/**
 * Agent 主循环：观察 → 决策 → 执行 → 再观察 → 判断。
 *
 * Kernel 只负责编排多轮交互、传播中断、持久化回合，并在同一入口控制上下文预算。
 * 计划编译冻结 Channel 的共享分类结果，实际执行仍由 Channel 复核；只有 Gate 能签发
 * 写入 authority，计划本身不能批准或执行页面变更。
 */

export type StopReason = DurableRunResolution['kind'];

export interface TurnResult {
  stopReason:
    | StopReason
    | 'awaiting_approval'
    | 'approval_resolved'
    | 'needs_input'
    | 'interrupted';
  /** 返回给用户的总结；回合被提前终止时可能缺失。 */
  summary?: string;
  /** terminal Run 的完整结构化结论；active suspension 与 checkpoint 中断时缺失。 */
  resolution?: DurableRunResolution;
  /** Active Run 等待后续对话输入时返回其稳定身份。 */
  runId?: string;
  rounds: number;
}

/** Kernel 对终端展示层的最小接口。 */
export interface KernelUI {
  onTextDelta(delta: string): void;
  /** 只展示一行进度，详细过程留在审计记录中。 */
  onProgress(purpose: string, command: readonly string[]): void;
  /**
   * 工具结束后可更新当前进度行。仅当该行仍是最后输出时调用；若确认卡或通知已经
   * 插入，则跳过更新，避免重写并覆盖无关内容。
   */
  onProgressDone?(ok: boolean): void;
  /**
   * 向用户发出通知。warning 表示需要处理的可恢复异常，error 表示回合因未处理异常
   * 结束，info 表示审计或会话保存等后台故障。缺省为 info，以兼容旧调用方。
   */
  onNotice(message: string, kind?: 'warning' | 'error' | 'info'): void;
}

export interface KernelDeps {
  llm: LlmClient;
  channel: Channel;
  gate: Gate;
  perception: Perception;
  sessionStore: SessionStore;
  runStore: RunStore;
  log: OperationLog;
  ui: KernelUI;
  maxRounds: number;
  runBudget: DurableRunBudgetLimits;
  budget: number;
  minKeepTurns: number;
  charsPerToken: number;
  /**
   * 跨会话 Memory 是可选增强；缺失时主循环仍保持原有行为，便于重放旧 trace。
   */
  memory?: MemoryPort;
}

export class Kernel {
  private readonly capabilityManager: CapabilityManager;
  private readonly capabilityRuntime: CapabilityRuntime;
  private readonly capabilityExecutor: CapabilityExecutor;
  private readonly browserExecutor: BrowserExecutor;
  private readonly operationRecorder: OperationRecorder;
  private readonly actionRecovery: ActionRecovery;
  private readonly effectReconciler: BrowserEffectReconciler;
  private readonly completionGate: CompletionGate;

  constructor(private readonly deps: KernelDeps) {
    this.capabilityRuntime = new CapabilityRuntime(deps.channel);
    this.capabilityManager = new CapabilityManager({
      runtime: this.capabilityRuntime,
      currentUrl: (signal) => deps.perception.currentUrl(signal),
      registry: CAPABILITY_REGISTRY,
    });
    this.capabilityExecutor = new CapabilityExecutor({
      manager: this.capabilityManager,
      runtime: this.capabilityRuntime,
      gate: deps.gate,
      ui: deps.ui,
    });
    this.browserExecutor = new BrowserExecutor({
      channel: deps.channel,
      gate: deps.gate,
      perception: deps.perception,
      ui: deps.ui,
      recordTiming: debugRuntimeTiming,
    });
    this.operationRecorder = new OperationRecorder({
      log: deps.log,
      gate: deps.gate,
      ui: deps.ui,
    });
    const actionAudit = new ActionAudit(deps.log);
    this.effectReconciler = new BrowserEffectReconciler(deps.perception, {
      manager: this.capabilityManager,
      runtime: this.capabilityRuntime,
    });
    this.actionRecovery = new ActionRecovery({
      audit: actionAudit,
      effect: this.effectReconciler,
      fence: deps.runStore,
    });
    const completionRevalidator = new BrowserCompletionRevalidator(
      deps.perception,
      this.effectReconciler,
    );
    this.completionGate = new CompletionGate(actionAudit, completionRevalidator);
  }

  /**
   * 执行一个有界 Agent 回合。Run 先持久化用户指令，再在模型结果和每个工具结果边界提交；
   * terminal 后才把完整协议历史幂等投影到 Session，checkpoint 失败时不启动后续外部动作。
   */
  async runTurn(
    session: Session,
    sessionId: string,
    instruction: string,
    signal?: AbortSignal,
    templateContext?: { name: string; data: string },
  ): Promise<TurnResult> {
    let run: DurableRun;
    try {
      run = await this.deps.runStore.create({
        sessionId,
        instruction,
        ...(templateContext ? { templateContext } : {}),
        maxRounds: this.deps.maxRounds,
        modelId: this.deps.llm.modelId ?? 'unknown',
        budget: this.deps.runBudget,
      });
    } catch (error) {
      this.deps.ui.onNotice(
        checkpointFailureMessage(error),
        'error',
      );
      return { stopReason: 'interrupted', rounds: 0 };
    }
    session.addUser(instruction);
    return this.executeRun(session, run, false, signal);
  }

  /** 显式 claim 一个 active Run，重建其协议历史和实时页面边界后继续执行。 */
  async resumeRun(
    session: Session,
    runId: string,
    signal?: AbortSignal,
  ): Promise<TurnResult> {
    let run: DurableRun | null;
    try {
      run = await this.deps.runStore.claim(runId);
    } catch (error) {
      this.deps.ui.onNotice(checkpointFailureMessage(error), 'error');
      return { stopReason: 'interrupted', rounds: 0 };
    }
    if (!run) {
      const summary = 'This interrupted task is no longer available to resume.';
      this.deps.ui.onNotice(summary, 'warning');
      return { stopReason: 'blocked', rounds: 0, summary };
    }

    hydrateSessionFromRun(session, run);
    if (run.wait?.kind === 'user_input') return userInputWaitResult(run);
    if (run.phase !== 'projecting_session' && !exhaustedRunBudget(run)) {
      const observation = await this.browserExecutor.recoveryObservation(signal);
      if (observation) {
        try {
          const recovered = await this.checkpointRecoveryObservation(
            run,
            observation,
            signal,
          );
          run = recovered.run;
          session.setRecoveryObservation(recovered.observation);
        } catch (error) {
          this.deps.ui.onNotice(checkpointFailureMessage(error), 'error');
          return { stopReason: 'interrupted', rounds: run.rounds.length };
        }
      } else {
        this.deps.ui.onNotice(
          'The live page could not be observed during recovery. Earlier browser references remain invalid.',
          'warning',
        );
      }
    }

    const committedTools = run.rounds.reduce(
      (count, checkpoint) => count + Object.keys(checkpoint.toolResults).length,
      0,
    );
    this.deps.ui.onNotice(
      `Resuming interrupted task ${run.id.slice(0, 8)} at round ${run.round}. `
        + `Reusing ${run.rounds.length} committed model result${run.rounds.length === 1 ? '' : 's'} `
        + `and ${committedTools} committed tool result${committedTools === 1 ? '' : 's'}.`,
      'info',
    );
    if (run.wait?.kind === 'approval') {
      return this.reviewPendingApproval(run, claimFor(run), signal);
    }
    return this.executeRun(session, run, true, signal);
  }

  /** 将用户回答提交为 pending `request_input` 的结果，并继续同一个 durable Run。 */
  async provideRunInput(
    session: Session,
    runId: string,
    answer: string,
    signal?: AbortSignal,
  ): Promise<TurnResult> {
    let run: DurableRun | null;
    try {
      run = await this.deps.runStore.claim(runId);
    } catch (error) {
      this.deps.ui.onNotice(checkpointFailureMessage(error), 'error');
      return { stopReason: 'interrupted', rounds: 0 };
    }
    if (!run) {
      const summary = 'This task is no longer available to receive an answer.';
      this.deps.ui.onNotice(summary, 'warning');
      return { stopReason: 'blocked', rounds: 0, summary };
    }
    const wait = run.wait?.kind === 'user_input' ? run.wait : undefined;
    if (wait?.kind !== 'user_input') {
      const summary = 'This task is not waiting for conversational input.';
      this.deps.ui.onNotice(summary, 'warning');
      return { stopReason: 'blocked', rounds: run.rounds.length, summary };
    }

    try {
      run = await this.deps.runStore.provideUserInput(
        claimFor(run),
        wait.requestId,
        answer,
      );
    } catch (error) {
      this.deps.ui.onNotice(checkpointFailureMessage(error), 'error');
      return { stopReason: 'interrupted', rounds: run.rounds.length };
    }
    const checkpoint = modelRound(run, wait.round);
    const result = checkpoint.toolResults[wait.toolCallId];
    if (!result) {
      this.deps.ui.onNotice('The user answer checkpoint has no tool result.', 'error');
      return { stopReason: 'interrupted', rounds: run.rounds.length };
    }
    session.addToolResult(wait.toolCallId, result.content);

    const budgetExhausted = exhaustedRunBudget(run);
    const observation = budgetExhausted
      ? undefined
      : await this.browserExecutor.recoveryObservation(signal);
    if (observation) {
      try {
        const recovered = await this.checkpointRecoveryObservation(
          run,
          observation,
          signal,
        );
        run = recovered.run;
        session.setRecoveryObservation(recovered.observation);
      } catch (error) {
        this.deps.ui.onNotice(checkpointFailureMessage(error), 'error');
        return { stopReason: 'interrupted', rounds: run.rounds.length };
      }
    } else if (!budgetExhausted) {
      this.deps.ui.onNotice(
        'The live page could not be observed after receiving the answer. Earlier browser references remain invalid.',
        'warning',
      );
    }
    return this.executeRun(session, run, true, signal);
  }

  /**
   * 将实时恢复观察与已消失的 verified 页面效果原子提交。
   *
   * @remarks
   * 只在 expected-before 已被实时页面证明时失效旧效果；无法定位或页面不匹配保持未决，
   * 不会仅凭进程重启就允许潜在的外部写重放。
   */
  private async checkpointRecoveryObservation(
    run: DurableRun,
    observation: { url: string; snapshot: string },
    signal?: AbortSignal,
  ): Promise<{ run: DurableRun; observation: { url: string; snapshot: string } }> {
    const effectInvalidations: NonNullable<RecoveryObservationInput['effectInvalidations']> = [];
    for (const action of completionEffectFrontier(run)) {
      if (action.effectInvalidation) continue;
      const result = await this.effectReconciler.verifyExpectedAfter(action, signal);
      if (result.status !== 'failed') continue;
      effectInvalidations.push({
        actionId: action.id,
        summary: 'Recovery revalidation found the target at its expected pre-write state.',
      });
    }

    const recoveryObservation = effectInvalidations.length === 0
      ? observation
      : {
          url: observation.url,
          snapshot: [
            '[Authoritative recovery effect reconciliation]',
            'The following historical Action result(s) are no longer true in the live browser. '
              + 'Treat them as NOT COMPLETED in the current page state, even though their older '
              + 'tool results correctly say they succeeded in the previous browser:',
            ...effectInvalidations.map((item) => (
              `- ${item.actionId}: ${plannedActionPurpose(run, run.actions[item.actionId]!)}`
            )),
            'The runtime already performed the required before-state readback and conclusively found '
              + 'each target at its expected pre-write state. Do not spend another round checking '
              + 'whether these effects are missing. Rebuild one still-required effect as your next '
              + 'action, using a fresh target from the recovery snapshot. An identical write is '
              + 'allowed, but it must pass through the Gate again. Old element references and '
              + 'approvals remain invalid.',
            '',
            observation.snapshot,
          ].join('\n'),
        };
    const committed = await this.deps.runStore.recordRecoveryObservation(
      claimFor(run),
      {
        ...recoveryObservation,
        ...(effectInvalidations.length > 0 ? { effectInvalidations } : {}),
      },
    );
    if (effectInvalidations.length > 0) {
      this.deps.ui.onNotice(
        `Recovery invalidated ${effectInvalidations.length} previously verified page effect(s) `
          + 'that are no longer present.',
        'warning',
      );
    }
    return { run: committed, observation: recoveryObservation };
  }

  private async reviewPendingApproval(
    run: DurableRun,
    claim: RunClaim,
    signal?: AbortSignal,
  ): Promise<TurnResult> {
    const wait = run.wait?.kind === 'approval' ? run.wait : undefined;
    const action = wait ? run.actions[wait.actionId] : undefined;
    const checkpoint = action
      ? run.rounds.find((candidate) => candidate.round === action.round)
      : undefined;
    const call = action
      ? checkpoint?.response.toolCalls.find((candidate) => candidate.id === action.toolCallId)
      : undefined;
    const planned = checkpoint?.plan?.kind === 'actions'
      ? checkpoint.plan.actions.find((candidate) => candidate.callId === action?.toolCallId)
      : undefined;
    if (!wait || !action || !planned) {
      const summary = 'The pending approval could not be reconstructed safely.';
      this.deps.ui.onNotice(summary, 'warning');
      return { stopReason: 'awaiting_approval', rounds: run.rounds.length, summary };
    }
    let review;
    if (planned.invocation.kind === 'capability') {
      const invocation = planned.invocation;
      const active = (await this.capabilityManager.resolve(signal)).active;
      const capability = capabilityForId(invocation.capabilityId, active.capabilities);
      const resolved = capability
        && capability.fingerprint === invocation.fingerprint
        && invocation.operationName
        ? this.capabilityRuntime.bindOperation(
            capability,
            invocation.operationName,
            invocation.input,
          )
        : undefined;
      if (
        !resolved?.ok
        || resolved.invocation.kind !== 'page'
        || resolved.invocation.operation.effect !== 'composite-write'
      ) {
        const summary = 'The pending Page capability plugin is no longer active.';
        this.deps.ui.onNotice(summary, 'warning');
        return { stopReason: 'awaiting_approval', rounds: run.rounds.length, summary };
      }
      const authorization = action.authorization;
      if (authorization?.mode !== 'human') {
        const summary = 'The pending capability Action has no human approval request.';
        this.deps.ui.onNotice(summary, 'warning');
        return { stopReason: 'awaiting_approval', rounds: run.rounds.length, summary };
      }
      review = await this.deps.gate.reviewPendingCompositeApproval(
        resolved.invocation,
        capabilityPurpose(invocation.input),
        {
          requestId: authorization.requestId,
          strength: authorization.strength,
          durablePageDigest: action.pageDigest,
          intentDigest: action.intentDigest,
          payloadDigest: authorization.payloadDigest,
          presentationDigest: authorization.presentationDigest,
        },
        signal,
      );
    } else {
      const parsed = planned.invocation.kind === 'browser'
        ? {
            ok: true as const,
            command: planned.invocation.command,
            purpose: planned.invocation.purpose,
          }
        : call
          ? parseBrowserCall(call.rawArguments)
          : undefined;
      if (!parsed?.ok) {
        const summary = 'The pending browser approval could not be reconstructed safely.';
        this.deps.ui.onNotice(summary, 'warning');
        return { stopReason: 'awaiting_approval', rounds: run.rounds.length, summary };
      }
      review = await this.deps.gate.reviewPendingApproval(
        action,
        parsed.command,
        parsed.purpose,
        signal,
      );
    }
    if (review.kind === 'invalid') {
      this.deps.ui.onNotice(review.message, 'warning');
      return {
        stopReason: 'awaiting_approval',
        rounds: run.rounds.length,
        summary: review.message,
      };
    }
    if (review.kind === 'not_approved') {
      const correction = review.correction?.trim();
      const content = correction
        ? `The user rejected this browser change and instead instructed: ${correction}`
        : 'The user rejected this browser change. No browser change was made.';
      try {
        await this.deps.runStore.rejectAction(
          claim,
          action.id,
          wait.requestId,
          {
            content,
            trajectory: cloneTrajectory(run.trajectory),
            summary: 'The human approval request was rejected before dispatch.',
          },
        );
      } catch (error) {
        this.deps.ui.onNotice(checkpointFailureMessage(error), 'error');
        return { stopReason: 'interrupted', rounds: run.rounds.length };
      }
      return {
        stopReason: 'approval_resolved',
        rounds: run.rounds.length,
        summary: 'Rejection was saved. The browser was not changed.',
      };
    }
    try {
      await this.deps.runStore.authorizeAction(claim, action.id, wait.requestId);
    } catch (error) {
      this.deps.ui.onNotice(checkpointFailureMessage(error), 'error');
      return { stopReason: 'interrupted', rounds: run.rounds.length };
    }
    return {
      stopReason: 'approval_resolved',
      rounds: run.rounds.length,
      summary: 'Approval was saved. Resume this task to continue from the authorized boundary.',
    };
  }

  private async executeRun(
    session: Session,
    initial: DurableRun,
    recovered: boolean,
    signal?: AbortSignal,
  ): Promise<TurnResult> {
    let current = initial;
    const claim = claimFor(initial);
    const budgetMeter = new ActiveRunBudgetMeter();
    const requireBudget = async (): Promise<DurableRun> => {
      const charged = await this.deps.runStore.chargeBudget(
        claim,
        { activeTimeMs: budgetMeter.take() },
      );
      const exhausted = exhaustedRunBudget(charged);
      if (exhausted) throw new RunBudgetExceededError(exhausted.code, exhausted.summary);
      return charged;
    };
    const evidence = new EvidenceLifecycle(this.deps.memory);
    restoreEvidence(current, evidence);
    const knowledgeTools = new KnowledgeToolExecutor({
      memory: this.deps.memory,
      ui: this.deps.ui,
      recordTiming: debugRuntimeTiming,
    });
    const browser = this.browserExecutor;
    const trajectory = cloneTrajectory(current.trajectory);
    const roundContext = new RoundContext({
      memory: this.deps.memory,
      capabilityManager: this.capabilityManager,
      ui: this.deps.ui,
      budget: this.deps.budget,
      minKeepTurns: this.deps.minKeepTurns,
      charsPerToken: this.deps.charsPerToken,
    });
    const dispatcher = new ToolDispatcher({
      capabilityManager: this.capabilityManager,
      capabilityExecutor: this.capabilityExecutor,
      browser,
      knowledge: knowledgeTools,
      evidence,
      captureRouteArrival: Boolean(this.deps.memory?.offerRoute),
      ui: this.deps.ui,
      record: (parsed, outcome, rawInstruction, knowledgeUsed, action) => (
        action
          ? this.deps.runStore.withClaimFence(
              claim,
              (fencedClaim) => this.operationRecorder.record(
                parsed,
                outcome,
                rawInstruction,
                knowledgeUsed,
                action,
                fencedClaim,
              ),
            )
          : this.operationRecorder.record(
              parsed,
              outcome,
              rawInstruction,
              knowledgeUsed,
            )
      ),
      lifecycle: {
        started: async (action, round) => {
          await requireBudget();
          await this.deps.runStore.markToolStarted(claim, round, action.callId);
        },
        actionPrepared: async (planned, round, intent) => {
          await requireBudget();
          const prepared = await this.deps.runStore.prepareAction(claim, {
            round,
            toolCallId: planned.callId,
            verb: intent.verb,
            purpose: durableActionPurpose(intent),
            pageDigest: durableFactDigest(intent.pageDigest),
            ...(intent.target ? { target: { ...intent.target } } : {}),
            reconciliation: durableEffectContract(intent.effect, Boolean(intent.target)),
            authorization: intent.authorization,
          });
          const actionId = durableActionId(claim.runId, round, planned.callId);
          const action = prepared.actions[actionId];
          if (!action) {
            throw new RunCheckpointError(`Prepared action ${actionId} is missing.`);
          }
          if (action.duplicateOf) {
            return {
              kind: 'duplicate',
              actionId,
              duplicateOf: action.duplicateOf,
              message:
                `This write duplicates terminal Action ${action.duplicateOf}. It was not sent `
                + 'to the Gate or browser. Inspect the live state or choose a different action.',
            };
          }
          if (action.authorization?.mode === 'human') budgetMeter.pause();
          return {
            kind: 'prepared',
            actionId,
            ...(action.authorization?.mode === 'human'
              ? { requestId: action.authorization.requestId }
              : {}),
          };
        },
        actionAuthorized: async (actionId, requestId) => {
          budgetMeter.resume();
          const authorized = await this.deps.runStore.authorizeAction(
            claim,
            actionId,
            requestId,
          );
          const authorization = authorized.actions[actionId]?.authorization;
          if (
            authorization?.mode !== 'human'
            || authorization.status !== 'approved'
            || !authorization.decidedAt
          ) {
            throw new RunCheckpointError(
              `Authorized action ${actionId} has no durable human decision.`,
            );
          }
          return { requestId: authorization.requestId, decidedAt: authorization.decidedAt };
        },
        actionApprovalSettled: () => budgetMeter.resume(),
        actionDispatching: async (actionId) => {
          budgetMeter.resume();
          await requireBudget();
          await this.deps.runStore.markActionDispatching(claim, actionId);
        },
        completed: async (action, round, result) => {
          budgetMeter.resume();
          await this.deps.runStore.commitToolResult(
            claim,
            round,
            action.callId,
            checkpointToolResult(result, trajectory, budgetMeter.take()),
          );
        },
      },
    });

    try {
      if (current.phase === 'projecting_session') {
        return this.projectTerminal(session, current, claim);
      }

      if (current.wait?.kind === 'user_input') return userInputWaitResult(current);

      if (current.completion?.status === 'checking') {
        current = await requireBudget();
        current = await this.resolvePendingCompletion(
          session,
          current,
          claim,
          trajectory,
          signal,
        );
        if (current.phase === 'projecting_session') {
          return this.projectTerminal(session, current, claim);
        }
      }

      const template = await roundContext.resolveTemplate(current.templateContext, signal);
      if (!template.ok) {
        this.deps.ui.onNotice(template.reason, 'warning');
        return this.prepareTerminal(
          session,
          current,
          claim,
          {
            kind: 'blocked',
            code: 'template_unavailable',
            summary: template.reason,
          },
        );
      }

      let recoveringDispatch = recovered && current.phase === 'dispatching_tools';
      let disclosedCapabilities: ActiveCapabilitySet | undefined;

      while (current.lifecycle === 'active') {
        if (current.wait?.kind === 'user_input') return userInputWaitResult(current);

        if (!(recoveringDispatch && pendingSideEffectActionIds(current).length > 0)) {
          current = await requireBudget();
        }

        if (current.completion?.status === 'checking') {
          current = await this.resolvePendingCompletion(
            session,
            current,
            claim,
            trajectory,
            signal,
          );
          continue;
        }

        if (signal?.aborted) {
          const resolution = cancellationResolution(current);
          return this.prepareTerminal(
            session,
            current,
            claim,
            resolution,
            resolution.summary,
          );
        }

        if (current.phase === 'projecting_session') {
          return this.projectTerminal(session, current, claim);
        }

        if (current.phase === 'ready_for_model' || current.phase === 'model_in_flight') {
          if (current.round > current.maxRounds) {
            return this.prepareTerminal(
              session,
              current,
              claim,
              failureResolution(
                current,
                'max_rounds',
                'The run reached its maximum model-round budget before the task was resolved.',
              ),
            );
          }

          const round = current.round;
          const requiredRuntimeContext = [
            template.text,
            durableProgressPrompt(current.progress),
            rejectedPlanFeedback(current),
          ].filter(Boolean).join('\n\n');
          const prepared = await roundContext.prepare(
            session,
            current.instruction,
            round,
            requiredRuntimeContext,
            evidence,
            signal,
          );
          if (!prepared.ok) {
            return this.prepareTerminal(
              session,
              current,
              claim,
              failureResolution(current, 'context_budget', prepared.message),
            );
          }

          current = await requireBudget();
          current = await this.deps.runStore.markModelStarted(claim, round);
          const agentStarted = Date.now();
          const agentRetriesBefore = llmRetryCount(this.deps.llm);
          const response = await this.deps.llm.chat(
            prepared.packed.messages,
            prepared.packed.tools,
            signal ? { signal } : undefined,
          );
          debugRuntimeTiming({
            turnRunId: current.id,
            stage: 'main_agent',
            round,
            durationMs: Date.now() - agentStarted,
            status: 'ok',
            providerRetries: llmRetryCount(this.deps.llm) - agentRetriesBefore,
          });

          const plan = compileActionPlan(
            response,
            prepared.disclosure.active,
            this.capabilityRuntime,
          );
          current = await this.deps.runStore.commitModel(
            claim,
            round,
            response,
            toolsetDigest(prepared.packed.tools),
            capabilityBindings(prepared.disclosure.active),
            plan,
            {
              activeTimeMs: budgetMeter.take(),
              providerUsage: response.usage,
            },
          );
          if (!hasInvalidatedCompletionEffect(current)) {
            session.consumeRecoveryBoundary();
          }
          evidence.recordUsed(
            response.text,
            response.toolCalls.map((call) => call.rawArguments),
          );
          if (!(plan.kind === 'rejected' && response.toolCalls.length === 0)) {
            session.addAssistant(response.raw);
          }
          if (plan.kind === 'semantic_response') {
            return this.projectTerminal(session, current, claim);
          }
          if (plan.kind === 'rejected') {
            this.deps.ui.onNotice(
              `The model action plan was rejected before execution: ${plan.message}`,
              'warning',
            );
            appendRoundToolResults(session, current, round);
            disclosedCapabilities = undefined;
          } else {
            disclosedCapabilities = plan.kind === 'actions'
              ? prepared.disclosure.active
              : undefined;
          }

          continue;
        }

        const round = current.round;
        let checkpoint = modelRound(current, round);
        if (recoveringDispatch) {
          const resolution = await this.capabilityManager.resolve(signal);
          const recoveredTools = await this.recoverPendingTools(
            current,
            claim,
            checkpoint,
            resolution.active,
            trajectory,
            dispatcher,
            signal,
          );
          current = recoveredTools.run;
          disclosedCapabilities = resolution.active;
          recoveringDispatch = false;
          if (recoveredTools.blocked || current.phase !== 'dispatching_tools') {
            appendRoundToolResults(session, current, round);
            continue;
          }
          checkpoint = modelRound(current, round);
        }

        const plan = checkpoint.plan;
        if (!plan || plan.kind !== 'actions') {
          throw new Error(`Run ${current.id} has no executable normalized plan at its dispatch cursor.`);
        }
        if (durableDuplicateReadCallIds(current, checkpoint).length > 0) {
          current = await this.deps.runStore.suppressDuplicateReads(claim, round);
          checkpoint = modelRound(current, round);
          if (current.phase !== 'dispatching_tools') {
            appendRoundToolResults(session, current, round);
            continue;
          }
        }
        const completedCallIds = new Set(Object.keys(checkpoint.toolResults));
        if (plan.actions.every((action) => completedCallIds.has(action.callId))) {
          throw new Error(`Run ${current.id} has no pending tool call at its dispatch cursor.`);
        }
        current = await requireBudget();
        const capabilities = disclosedCapabilities
          ?? (await this.capabilityManager.resolve(signal)).active;
        const dispatched = await dispatcher.dispatch(
          plan,
          completedCallIds,
          capabilities,
          trajectory,
          current.instruction,
          current.id,
          round,
          signal,
        );
        current = await requiredRun(this.deps.runStore, current.id);
        if (!hasInvalidatedCompletionEffect(current)) {
          session.consumeRecoveryBoundary();
        }
        restoreEvidence(current, evidence);
        appendRoundToolResults(session, current, round);
        disclosedCapabilities = undefined;

        if (dispatched.kind === 'stop' && dispatched.outcome === 'done') {
          await this.maybeOfferRoute(
            trajectory,
            current.instruction,
            dispatched.summary,
            signal,
          );
        }
      }

      throw new Error(`Run ${current.id} left the active lifecycle without projection.`);
    } catch (error) {
      if (error instanceof RunBudgetExceededError) {
        current = await this.deps.runStore.get(current.id) ?? current;
        if (current.completion?.status === 'checking') {
          current = await this.deps.runStore.resolveCompletion(
            claim,
            current.completion.id,
            { status: 'rejected', reason: error.summary },
          );
        }
        this.deps.ui.onNotice(error.summary, 'warning');
        return this.prepareTerminal(
          session,
          current,
          claim,
          failureResolution(current, error.code, error.summary),
          'This tool call was not executed because the Run resource budget was exhausted.',
        );
      }
      if (error instanceof RunCheckpointError) {
        this.deps.ui.onNotice(checkpointFailureMessage(error), 'error');
        return { stopReason: 'interrupted', rounds: current.rounds.length };
      }
      if (error instanceof ActionRecoveryCheckpointError) {
        this.deps.ui.onNotice(error.message, 'error');
        return { stopReason: 'interrupted', rounds: current.rounds.length };
      }

      current = await this.deps.runStore.get(current.id) ?? current;
      if (error instanceof ChannelExecutionError) {
        return this.handleChannelInterruption(
          session,
          current,
          claim,
          error,
          signal,
        );
      }
      if (isAbortError(error)) {
        const resolution = cancellationResolution(current);
        return this.prepareTerminal(
          session,
          current,
          claim,
          resolution,
          resolution.summary,
        );
      }
      this.deps.ui.onNotice(
        `This turn stopped on an error: ${error instanceof Error ? error.message : String(error)}`,
        'error',
      );
      return this.prepareTerminal(
        session,
        current,
        claim,
        failureResolution(
          current,
          'internal_error',
          'The Kernel stopped unexpectedly before the task could be resolved.',
        ),
        'This tool call did not complete because the Kernel stopped unexpectedly. Inspect the current page before deciding what to do next.',
      );
    }
  }

  /** 把活进程中的浏览器中断收敛到与崩溃恢复相同的 UNKNOWN Action 路径。 */
  private async handleChannelInterruption(
    session: Session,
    run: DurableRun,
    claim: RunClaim,
    error: ChannelExecutionError,
    signal?: AbortSignal,
  ): Promise<TurnResult> {
    const summary = channelInterruptionSummary(error);
    const dispatching = Object.values(run.actions).filter((action) => (
      action.status === 'dispatching'
      && !modelRound(run, action.round).toolResults[action.toolCallId]
    ));
    if (dispatching.length === 0) {
      this.deps.ui.onNotice(summary, error.reason === 'cancelled' ? 'warning' : 'error');
      const resolution = error.reason === 'cancelled'
        ? cancellationResolution(run)
        : failureResolution(run, 'browser_command_interrupted', summary);
      return this.prepareTerminal(session, run, claim, resolution, summary);
    }

    let current = run;
    const trajectory = cloneTrajectory(run.trajectory);
    try {
      if (!error.sideEffectPossible) {
        for (const action of dispatching) {
          current = await this.deps.runStore.commitToolResult(
            claim,
            action.round,
            action.toolCallId,
            {
              content: `${summary} No browser write was dispatched.`,
              synthetic: true,
              trajectory: cloneTrajectory(trajectory),
              action: {
                actionId: action.id,
                status: 'cancelled',
                auditRecorded: false,
                summary: 'The browser process did not start, so the write was not dispatched.',
              },
            },
          );
        }
      } else {
        for (const action of dispatching) {
          current = await this.deps.runStore.markActionUnknown(
            claim,
            action.id,
            interruptionReason(error),
          );
          const unknown = current.actions[action.id]!;
          const reconciliation = await this.reconcileWithinSafetyWindow(claim, unknown);
          if (reconciliation.status === 'verified') {
            trajectory.steps.push(action.purpose);
            trajectory.writes++;
          }
          current = await this.deps.runStore.commitToolResult(
            claim,
            action.round,
            action.toolCallId,
            {
              content: reconciliation.content,
              synthetic: true,
              trajectory: cloneTrajectory(trajectory),
              action: {
                actionId: action.id,
                status: reconciliation.status,
                auditRecorded: reconciliation.auditRecorded,
                summary: reconciliation.content,
              },
            },
          );
        }
      }
    } catch (recoveryError) {
      const message = recoveryError instanceof ActionRecoveryCheckpointError
        ? recoveryError.message
        : 'The interrupted browser write could not be reconciled at this durable boundary. Use /resume without replaying it.';
      this.deps.ui.onNotice(message, 'error');
      return { stopReason: 'interrupted', rounds: current.rounds.length };
    }

    const completedRound = dispatching[0]!.round;
    appendRoundToolResults(session, current, completedRound);
    if (current.phase === 'projecting_session') {
      return this.projectTerminal(session, current, claim);
    }
    if (error.reason === 'cancelled') {
      const resolution = cancellationResolution(current);
      return this.prepareTerminal(session, current, claim, resolution, resolution.summary);
    }
    if (!error.sideEffectPossible) {
      return this.prepareTerminal(
        session,
        current,
        claim,
        failureResolution(current, 'browser_command_interrupted', summary),
        summary,
      );
    }
    return this.executeRun(session, current, false, signal);
  }

  /** 对账读取允许短暂重试，但永远不会取得 Channel 写能力或复用原取消信号。 */
  private async reconcileWithinSafetyWindow(
    claim: RunClaim,
    action: DurableAction,
  ): Promise<ActionRecoveryResult> {
    const controller = new AbortController();
    const deadline = Date.now() + SAFETY_RECONCILIATION_TIMEOUT_MS;
    const timeout = setTimeout(() => controller.abort(), SAFETY_RECONCILIATION_TIMEOUT_MS);
    try {
      for (;;) {
        try {
          return await this.actionRecovery.reconcile(claim, action, controller.signal);
        } catch (error) {
          if (!(error instanceof ChannelExecutionError)) throw error;
          if (Date.now() >= deadline || controller.signal.aborted) {
            return {
              status: 'recovery_required',
              auditRecorded: false,
              content:
                'The live page could not be read within the safety reconciliation window. '
                + 'The interrupted write remains OUTCOME_UNKNOWN and was not replayed.',
            };
          }
          await delay(SAFETY_RECONCILIATION_RETRY_MS);
        }
      }
    } finally {
      clearTimeout(timeout);
      controller.abort();
    }
  }

  private async recoverPendingTools(
    run: DurableRun,
    claim: RunClaim,
    checkpoint: DurableModelRound,
    currentCapabilities: ActiveCapabilitySet,
    trajectory: Trajectory,
    dispatcher: ToolDispatcher,
    signal?: AbortSignal,
  ): Promise<{ run: DurableRun; blocked: boolean }> {
    if (!checkpoint.plan || checkpoint.plan.kind !== 'actions') {
      const summary = 'This interrupted run predates atomic normalized plans and cannot resume tool dispatch safely.';
      this.deps.ui.onNotice(summary, 'warning');
      const blocked = await this.deps.runStore.prepareTerminal(
        claim,
        blockedResolution(run, 'incompatible_recovery', summary),
        'This legacy tool call was not replayed after restart. Inspect the current page before starting a new instruction.',
      );
      return { run: blocked, blocked: true };
    }
    const plannedActions = new Map(
      checkpoint.plan.actions.map((action) => [action.callId, action]),
    );
    const pending = checkpoint.response.toolCalls.filter(
      (call) => !checkpoint.toolResults[call.id],
    );
    let current = run;
    for (const call of pending) {
      const action = actionForTool(current, checkpoint.round, call.id);
      if (!action) continue;

      if (action.status === 'intent_committed') {
        current = await this.deps.runStore.commitToolResult(
          claim,
          checkpoint.round,
          call.id,
          {
            content:
              'The interrupted write did not enter dispatch and was not executed. '
              + 'Its old browser reference and approval were discarded; inspect the live page and replan.',
            synthetic: true,
            trajectory: cloneTrajectory(trajectory),
            action: {
              actionId: action.id,
              status: 'cancelled',
              auditRecorded: false,
              summary: 'The interrupted write was cancelled before dispatch.',
            },
          },
        );
        continue;
      }

      if (action.status === 'authorized') {
        const planned = plannedActions.get(call.id);
        if (!planned) {
          throw new ActionRecoveryCheckpointError(
            `Authorized action ${action.id} is missing from its normalized plan.`,
          );
        }
        const dispatched = planned.invocation.kind === 'capability'
          ? await dispatcher.resumeAuthorizedCapabilityAction(
              planned,
              action,
              currentCapabilities,
              trajectory,
              current.instruction,
              current.id,
              checkpoint.round,
              signal,
            )
          : await dispatcher.resumeAuthorizedBrowserAction(
              planned,
              action,
              trajectory,
              current.instruction,
              current.id,
              checkpoint.round,
              signal,
            );
        current = await requiredRun(this.deps.runStore, current.id);
        if (dispatched.kind === 'stop') {
          return { run: current, blocked: true };
        }
        continue;
      }

      if (action.status !== 'unknown') {
        const summary = 'The interrupted write has an inconsistent durable action state and requires recovery.';
        this.deps.ui.onNotice(summary, 'warning');
        const blocked = await this.deps.runStore.prepareTerminal(
          claim,
          blockedResolution(current, 'incompatible_recovery', summary),
          'This interrupted write could not be reconciled safely.',
        );
        return { run: blocked, blocked: true };
      }

      const reconciliation = await this.reconcileWithinSafetyWindow(claim, action);
      if (reconciliation.status === 'verified') {
        trajectory.steps.push(action.purpose);
        trajectory.writes++;
      }
      current = await this.deps.runStore.commitToolResult(
        claim,
        checkpoint.round,
        call.id,
        {
          content: reconciliation.content,
          synthetic: true,
          trajectory: cloneTrajectory(trajectory),
          action: {
            actionId: action.id,
            status: reconciliation.status,
            auditRecorded: reconciliation.auditRecorded,
            summary: reconciliation.content,
          },
        },
      );
      if (reconciliation.status === 'recovery_required') {
        this.deps.ui.onNotice(reconciliation.content, 'warning');
        return { run: current, blocked: true };
      }
    }

    const refreshed = modelRound(current, checkpoint.round);
    const stillPending = checkpoint.plan.actions.filter(
      (action) => !refreshed.toolResults[action.callId],
    );
    if (stillPending.length === 0) return { run: current, blocked: false };

    const decisions = stillPending.map((action) => ({
      action,
      decision: decideToolRecovery(
        action,
        Boolean(current.toolAttempts[`${checkpoint.round}:${action.callId}`]),
        currentCapabilities,
      ),
    }));
    const unsafe = decisions.find(({ decision }) => decision.kind === 'block');
    if (unsafe?.decision.kind === 'block') {
      const summary = [
        unsafe.decision.message,
        'The interrupted task stopped without replaying it. Inspect the current page and start a new instruction.',
      ].join(' ');
      this.deps.ui.onNotice(summary, 'warning');
      const blocked = await this.deps.runStore.prepareTerminal(
        claim,
        blockedResolution(current, 'recovery_policy', summary),
        'This interrupted tool call was not replayed after restart. Inspect the current page before deciding what to do next.',
      );
      return { run: blocked, blocked: true };
    }

    for (const { action, decision } of decisions) {
      if (decision.kind !== 'complete') continue;
      current = await this.deps.runStore.commitToolResult(
        claim,
        checkpoint.round,
        action.callId,
        {
          content: decision.content,
          synthetic: true,
          trajectory: cloneTrajectory(trajectory),
        },
      );
    }
    return { run: current, blocked: false };
  }

  private async prepareTerminal(
    session: Session,
    run: DurableRun,
    claim: RunClaim,
    resolution: KernelTerminalResolution,
    pendingToolContent?: string,
  ): Promise<TurnResult> {
    try {
      const prepared = run.phase === 'projecting_session'
        ? run
        : await this.deps.runStore.prepareTerminal(
          claim,
          resolution,
          pendingToolContent,
        );
      const checkpoint = prepared.rounds.find((candidate) => (
        candidate.round === prepared.round
      ));
      if (checkpoint?.response.toolCalls.length) {
        appendRoundToolResults(session, prepared, checkpoint.round);
      }
      return this.projectTerminal(session, prepared, claim);
    } catch (error) {
      this.deps.ui.onNotice(checkpointFailureMessage(error), 'error');
      return { stopReason: 'interrupted', rounds: run.rounds.length };
    }
  }

  /** 恢复或继续一个已落盘的 completion 候选；模型声明不能绕过 Completion Gate。 */
  private async resolvePendingCompletion(
    session: Session,
    run: DurableRun,
    claim: RunClaim,
    trajectory: Trajectory,
    signal?: AbortSignal,
  ): Promise<DurableRun> {
    const candidate = run.completion;
    if (!candidate || candidate.status !== 'checking') {
      throw new RunCheckpointError(`Run ${run.id} has no completion candidate to resolve.`);
    }
    const decision = await this.completionGate.verify(
      run,
      candidate,
      claim.generation,
      signal,
    );
    const resolved = await this.deps.runStore.resolveCompletion(claim, candidate.id, decision);
    if (candidate.toolCallId) {
      appendRoundToolResults(session, resolved, candidate.round);
    }
    if (decision.status === 'rejected') {
      this.deps.ui.onNotice(decision.reason, 'warning');
    } else if (candidate.outcome === 'done') {
      await this.maybeOfferRoute(
        trajectory,
        resolved.instruction,
        candidate.summary,
        signal,
      );
    }
    return resolved;
  }

  private async projectTerminal(
    session: Session,
    run: DurableRun,
    claim: RunClaim,
  ): Promise<TurnResult> {
    const terminal = run.pendingTerminal;
    if (!terminal) {
      this.deps.ui.onNotice(
        'This run reached session projection without a terminal result.',
        'error',
      );
      return { stopReason: 'interrupted', rounds: run.rounds.length };
    }
    try {
      await this.deps.sessionStore.appendRun(
        run.sessionId,
        run.id,
        messagesForRun(run),
      );
      session.markPersisted();
      await this.deps.runStore.completeProjection(claim);
      session.consumeRecoveryBoundary();
    } catch (error) {
      this.deps.ui.onNotice(
        error instanceof RunCheckpointError
          ? checkpointFailureMessage(error)
          : 'This run finished, but its session projection could not be committed. Use /resume to finalize it.',
        'error',
      );
      return { stopReason: 'interrupted', rounds: run.rounds.length };
    }
    const resolution = terminal.resolution;
    return {
      stopReason: resolution.kind,
      rounds: run.rounds.length,
      resolution,
      ...(resolution.summary ? { summary: resolution.summary } : {}),
    };
  }

  /**
   * 将成功且发生过写入的轨迹提议为 route。
   *
   * 纯浏览没有可复用写入路径，不应打扰用户；Memory 只是加速层，因此提议失败绝不能
   * 反向破坏已经成功的回合。
   */
  private async maybeOfferRoute(
    trajectory: Trajectory,
    instruction: string,
    summary: string | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.deps.memory?.offerRoute) return;
    if (trajectory.writes === 0) return;
    try {
      await this.deps.memory.offerRoute(
        {
          instruction,
          summary: summary ?? '',
          steps: trajectory.steps,
          writes: trajectory.writes,
          knowledgeUsed: trajectory.knowledgeUsed,
          ...(trajectory.snapshotBeforeLastWrite
            ? { snapshotBeforeLastWrite: trajectory.snapshotBeforeLastWrite }
            : {}),
          ...(trajectory.urlBeforeLastWrite
            ? { urlBeforeLastWrite: trajectory.urlBeforeLastWrite }
            : {}),
        },
        signal,
      );
    } catch {
      // 与召回相同：Memory 不可用时保持主任务成功。
    }
  }

}

function claimFor(run: DurableRun): RunClaim {
  return { runId: run.id, generation: run.generation };
}

function actionForTool(
  run: DurableRun,
  round: number,
  toolCallId: string,
): DurableAction | undefined {
  return Object.values(run.actions).find((action) => (
    action.round === round && action.toolCallId === toolCallId
  ));
}

function durableActionPurpose(intent: WriteRecoveryIntent): string {
  const target = intent.target;
  if (!target) return `${intent.verb} browser target`;
  const identity = [target.role || 'element', target.name ? `"${target.name}"` : '']
    .filter(Boolean)
    .join(' ');
  return target.column
    ? `${intent.verb} ${identity} in column "${target.column}"`
    : `${intent.verb} ${identity}`;
}

function cloneTrajectory(trajectory: Trajectory): Trajectory {
  return JSON.parse(JSON.stringify(trajectory)) as Trajectory;
}

function checkpointToolResult(
  result: ToolCheckpointResult,
  trajectory: Trajectory,
  activeTimeMs = 0,
) {
  return {
    ...result,
    trajectory: cloneTrajectory(trajectory),
    budgetCharge: { activeTimeMs },
  };
}

/** 只累计当前进程真正工作的 wall time；pause 区间不会跨 checkpoint 泄漏。 */
class ActiveRunBudgetMeter {
  private activeSince = Date.now();
  private pendingMs = 0;
  private paused = false;

  take(): number {
    const now = Date.now();
    if (!this.paused) this.pendingMs += Math.max(0, now - this.activeSince);
    const elapsed = Math.round(this.pendingMs);
    this.pendingMs = 0;
    this.activeSince = now;
    return elapsed;
  }

  pause(): void {
    if (this.paused) return;
    const now = Date.now();
    this.pendingMs += Math.max(0, now - this.activeSince);
    this.activeSince = now;
    this.paused = true;
  }

  resume(): void {
    if (!this.paused) return;
    this.activeSince = Date.now();
    this.paused = false;
  }
}

function toolsetDigest(tools: readonly ChatCompletionTool[]): string {
  return createHash('sha256').update(JSON.stringify(tools)).digest('hex');
}

function capabilityBindings(active: ActiveCapabilitySet): RunCapabilityBinding[] {
  return active.capabilities.flatMap((capability) => (
    capability.operations.map((operation) => ({
      toolName: operation.tool.name,
      capabilityId: capability.id,
      fingerprint: capability.fingerprint,
      effect: operation.effect,
    }))
  ));
}

function modelRound(run: DurableRun, round: number): DurableModelRound {
  const checkpoint = run.rounds.find((candidate) => candidate.round === round);
  if (!checkpoint) {
    throw new Error(`Run ${run.id} has no committed model result for round ${round}.`);
  }
  return checkpoint;
}

function rejectedPlanFeedback(run: DurableRun): string {
  const latest = [...run.rounds]
    .sort((left, right) => right.round - left.round)
    .find((checkpoint) => (
      checkpoint.plan?.kind === 'rejected'
      && checkpoint.response.toolCalls.length === 0
    ));
  if (!latest || latest.round !== run.round - 1 || latest.plan?.kind !== 'rejected') return '';
  return `[Previous model response rejected before execution]\n${latest.plan.message}`;
}

function cancellationResolution(run: DurableRun): KernelTerminalResolution {
  const actionIds = pendingSideEffectActionIds(run);
  if (actionIds.length > 0) {
    return outcomeUnknownResolution(
      actionIds,
      'Cancellation arrived after a write entered a possible execution interval. Its external effect has not been reconciled.',
    );
  }
  return {
    kind: 'cancelled',
    code: 'user_cancelled',
    summary: Object.values(run.actions).some((action) => action.interruption?.reason === 'cancelled')
      ? 'The user cancelled the task after every possible browser effect was reconciled.'
      : 'The user cancelled the task before any unresolved side effect existed.',
  };
}

function failureResolution(
  run: DurableRun,
  code: DurableFailureCode,
  summary: string,
): KernelTerminalResolution {
  const actionIds = pendingSideEffectActionIds(run);
  return actionIds.length > 0
    ? outcomeUnknownResolution(
        actionIds,
        `${summary} At least one possible write has not been reconciled.`,
      )
    : { kind: 'failed', code, summary };
}

function blockedResolution(
  run: DurableRun,
  code: Extract<DurableRunResolution, { kind: 'blocked' }>['code'],
  summary: string,
): KernelTerminalResolution {
  const actionIds = pendingSideEffectActionIds(run);
  return actionIds.length > 0
    ? outcomeUnknownResolution(
        actionIds,
        `${summary} At least one possible write has not been reconciled.`,
      )
    : { kind: 'blocked', code, summary };
}

/**
 * Projects a durable user-input suspension without closing or advancing its Run.
 *
 * @param run - Active Run whose wait has already been validated by the caller.
 * @returns Turn boundary carrying the same Run identity and recoverable question.
 *
 * @internal
 */
function userInputWaitResult(run: DurableRun): TurnResult {
  const wait = run.wait;
  if (wait?.kind !== 'user_input') {
    throw new RunCheckpointError(`Run ${run.id} has no pending user input request.`);
  }
  return {
    stopReason: 'needs_input',
    runId: run.id,
    rounds: run.rounds.length,
    summary: [wait.context, wait.question].filter(Boolean).join('\n\n'),
  };
}

/** 恢复边界在每个已失效的 frontier effect 被新 verified Action 覆盖前持续生效。 */
function hasInvalidatedCompletionEffect(run: DurableRun): boolean {
  return completionEffectFrontier(run).some((action) => action.effectInvalidation !== undefined);
}

/** 失效效果优先展示模型原始业务目的，避免 durable Action 的机械描述丢失目标值。 */
function plannedActionPurpose(run: DurableRun, action: DurableAction): string {
  const checkpoint = run.rounds.find((candidate) => candidate.round === action.round);
  const planned = checkpoint?.plan?.kind === 'actions'
    ? checkpoint.plan.actions.find((candidate) => candidate.callId === action.toolCallId)
    : undefined;
  return planned?.invocation.kind === 'browser'
    ? planned.invocation.purpose
    : action.purpose;
}

function hydrateSessionFromRun(session: Session, run: DurableRun): void {
  session.addUser(run.instruction);
  for (const checkpoint of [...run.rounds].sort((a, b) => a.round - b.round)) {
    if (isProtocolRejectedModelRound(checkpoint)) continue;
    session.addAssistant(checkpoint.response.raw);
    const complete = checkpoint.response.toolCalls.every(
      (call) => checkpoint.toolResults[call.id],
    );
    if (!complete) continue;
    for (const call of checkpoint.response.toolCalls) {
      session.addToolResult(call.id, checkpoint.toolResults[call.id]!.content);
    }
  }
}

function appendRoundToolResults(
  session: Session,
  run: DurableRun,
  round: number,
): void {
  const checkpoint = modelRound(run, round);
  const missing = checkpoint.response.toolCalls.find(
    (call) => !checkpoint.toolResults[call.id],
  );
  if (missing) {
    throw new Error(`Run ${run.id} is missing the result for tool call ${missing.id}.`);
  }
  for (const call of checkpoint.response.toolCalls) {
    session.addToolResult(call.id, checkpoint.toolResults[call.id]!.content);
  }
}

function messagesForRun(run: DurableRun): ChatCompletionMessageParam[] {
  const messages: ChatCompletionMessageParam[] = [
    { role: 'user', content: run.instruction },
  ];
  for (const checkpoint of [...run.rounds].sort((a, b) => a.round - b.round)) {
    if (isProtocolRejectedModelRound(checkpoint)) continue;
    messages.push(checkpoint.response.raw);
    for (const call of checkpoint.response.toolCalls) {
      const result = checkpoint.toolResults[call.id];
      if (!result) {
        throw new Error(`Run ${run.id} cannot project without tool result ${call.id}.`);
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: result.content });
    }
  }
  return messages;
}

function isProtocolRejectedModelRound(checkpoint: DurableModelRound): boolean {
  return checkpoint.plan?.kind === 'rejected' && checkpoint.response.toolCalls.length === 0;
}

function restoreEvidence(run: DurableRun, evidence: EvidenceLifecycle): void {
  for (const checkpoint of run.rounds) {
    for (const [callId, result] of Object.entries(checkpoint.toolResults)) {
      if (result.evidencePack) evidence.register(callId, result.evidencePack);
    }
  }
}

async function requiredRun(runStore: RunStore, runId: string): Promise<DurableRun> {
  const run = await runStore.get(runId);
  if (!run) throw new RunCheckpointError(`Run ${runId} disappeared after checkpoint.`);
  return run;
}

function checkpointFailureMessage(_error: unknown): string {
  return 'The durable checkpoint could not be committed. No later model or browser step was started. Use /resume to continue from the last committed boundary.';
}

function debugRuntimeTiming(event: {
  turnRunId: string;
  retrievalRunId?: string;
  stage: 'browser' | 'controller' | 'main_agent';
  round: number;
  durationMs: number;
  status: string;
  parallel?: boolean;
  providerRetries?: number;
}): void {
  debugLog(`[runtime-timing] ${JSON.stringify({
    at: new Date().toISOString(),
    ...event,
  })}`);
}

function llmRetryCount(llm: LlmClient): number {
  return typeof llm.retryCount === 'number' && Number.isFinite(llm.retryCount)
    ? llm.retryCount
    : 0;
}

function channelInterruptionSummary(error: ChannelExecutionError): string {
  const dispatch = error.sideEffectPossible
    ? 'The browser process started, so the command may have reached the page.'
    : 'The browser process did not start, so this command could not reach the page.';
  return `${error.message} ${dispatch}`;
}

function interruptionReason(error: ChannelExecutionError): DurableActionInterruptionReason {
  if (error.reason === 'start_failed') return 'process_exit';
  return error.reason;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const SAFETY_RECONCILIATION_TIMEOUT_MS = 15_000;
const SAFETY_RECONCILIATION_RETRY_MS = 250;

export type { ChatCompletionMessageParam };
