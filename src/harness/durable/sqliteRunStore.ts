import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { debugLog } from '../../runtime/logging/debug.js';
import { durableApprovalRequestId } from '../approval/contract.js';
import { completionEffectFrontier } from './completionFrontier.js';
import {
  isCompletionPermit,
  type CompletionPermit,
} from './completionGate.js';
import {
  completionPermitDigest,
  completionWitnessDigest,
  type CompletionWitnessInput,
  type TaskEvidenceInput,
} from './completionState.js';
import { durableIntentDigest } from './effectContract.js';
import {
  type DurableActionPlan,
} from './actionPlan.js';
import {
  emptyDurableProgress,
  recordDurableRoundProgress,
  type DurableProgressRound,
} from './progressState.js';
import { isKernelOutcomeUnknownResolution } from './runResolution.js';
import {
  applyRunBudgetCharge,
  assertRunBudgetAvailable,
  cloneRunBudgetLimits,
  durableRunBudgetProblem,
  emptyRunBudgetUsage,
} from './runBudget.js';
import {
  cloneDurableRunResolution,
  cloneRunSnapshot,
  isDurableFactDigest,
  parseRunSnapshot,
  sameOrderedStrings,
} from './runSnapshot.js';
import {
  actionForTool,
  activeModelRound,
  applyProgressStop,
  cloneDurableTrajectory as cloneTrajectory,
  commitModelCheckpoint,
  commitToolCheckpoint,
  completeSiblingCalls,
  dispatchModelRound,
  hasToolResult,
  isResolvedAction,
  modelCheckpointEventType,
  progressPayload,
  runTransitionError as transitionError,
  startModelCheckpoint,
  startToolCheckpoint,
  suppressDuplicateReadCheckpoints,
  toolCheckpointEventType,
} from './runTransition.js';
import {
  durableActionId,
  pendingSideEffectActionIds,
  RunCheckpointError,
  type CommitToolResultInput,
  type CreateRunInput,
  type DurableAction,
  type DurableActionInterruptionReason,
  type DurableRun,
  type DurableRunMeta,
  type DurableRunResolution,
  type FencedRunClaim,
  type KernelTerminalResolution,
  type PrepareActionInput,
  type RecoveryObservationInput,
  type RejectActionInput,
  type RunBudgetCharge,
  type RunCapabilityBinding,
  type RunClaim,
  type RunStore,
} from './run.js';

/**
 * SQLite-backed RunStore：每次 checkpoint 在一个事务中同时提交最新快照和控制事件。
 * 短外部投影可在 claim fence 内执行，防止 generation 在校验与副作用之间前进。
 * Session transcript 是 terminal 投影，不参与活动 Run 的恢复判断。
 */
export class SqliteRunStore implements RunStore {
  private readonly db: DatabaseSync;

  constructor(filePath: string) {
    mkdirSync(dirname(filePath), { recursive: true });
    this.db = new DatabaseSync(filePath);
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'completed', 'blocked', 'aborted', 'failed')),
        lifecycle TEXT NOT NULL DEFAULT 'active' CHECK (lifecycle IN ('active', 'terminal')),
        resolution_kind TEXT CHECK (resolution_kind IS NULL OR resolution_kind IN ('responded', 'succeeded', 'blocked', 'outcome_unknown', 'failed', 'cancelled')),
        phase TEXT NOT NULL CHECK (phase IN ('ready_for_model', 'model_in_flight', 'dispatching_tools', 'projecting_session')),
        round INTEGER NOT NULL CHECK (round >= 1),
        generation INTEGER NOT NULL CHECK (generation >= 1),
        state_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS one_active_run_per_session
        ON runs(session_id) WHERE status = 'active';

      CREATE TABLE IF NOT EXISTS run_events (
        run_id TEXT NOT NULL,
        sequence INTEGER NOT NULL CHECK (sequence >= 1),
        event_type TEXT NOT NULL,
        round INTEGER NOT NULL CHECK (round >= 1),
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(run_id, sequence),
        FOREIGN KEY(run_id) REFERENCES runs(run_id)
      );
    `);
    this.ensureRunResolutionColumns();
  }

  async create(input: CreateRunInput): Promise<DurableRun> {
    const now = new Date().toISOString();
    const run: DurableRun = {
      schemaVersion: 1,
      id: randomUUID(),
      sessionId: input.sessionId,
      instruction: input.instruction,
      ...(input.templateContext ? { templateContext: input.templateContext } : {}),
      lifecycle: 'active',
      phase: 'ready_for_model',
      round: 1,
      maxRounds: input.maxRounds,
      generation: 1,
      modelId: input.modelId,
      modelAttempts: {},
      toolAttempts: {},
      rounds: [],
      actions: {},
      trajectory: { steps: [], writes: 0, knowledgeUsed: [] },
      progress: emptyDurableProgress(),
      budget: {
        limits: cloneRunBudgetLimits(input.budget),
        usage: emptyRunBudgetUsage(),
      },
      lastEventSeq: 1,
      createdAt: now,
      updatedAt: now,
    };
    const budgetProblem = durableRunBudgetProblem(run);
    if (budgetProblem) throw new RunCheckpointError(`Invalid Run budget: ${budgetProblem}.`);

    this.transaction(() => {
      this.db.prepare(
        `INSERT INTO runs(
          run_id, session_id, status, lifecycle, resolution_kind, phase, round, generation,
          state_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        run.id,
        run.sessionId,
        databaseRunStatus(run),
        run.lifecycle,
        null,
        run.phase,
        run.round,
        run.generation,
        JSON.stringify(run),
        now,
        now,
      );
      this.insertEvent(run, 'RUN_CREATED', {
        instruction: run.instruction,
        templateContext: run.templateContext ?? null,
        maxRounds: run.maxRounds,
        modelId: run.modelId,
        budgetLimits: run.budget.limits,
      });
    });
    logCheckpoint(run, 'RUN_CREATED', {});
    return cloneRunSnapshot(run);
  }

  async get(runId: string): Promise<DurableRun | null> {
    try {
      const row = this.db.prepare('SELECT state_json FROM runs WHERE run_id = ?').get(runId);
      return row ? parseRunSnapshot(row.state_json) : null;
    } catch (error) {
      if (error instanceof RunCheckpointError) throw error;
      throw new RunCheckpointError(
        `Run state read failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async listActive(): Promise<DurableRunMeta[]> {
    const rows = this.db.prepare(
      `SELECT state_json FROM runs
       WHERE lifecycle = 'active'
       ORDER BY updated_at DESC, run_id ASC`,
    ).all();
    const active: DurableRunMeta[] = [];
    for (const row of rows) {
      try {
        const run = parseRunSnapshot(row.state_json);
        active.push({
          id: run.id,
          sessionId: run.sessionId,
          instruction: run.instruction,
          phase: run.phase,
          round: run.round,
          ...(run.wait ? { wait: { ...run.wait } } : {}),
          updatedAt: run.updatedAt,
        });
      } catch {
      }
    }
    return active;
  }

  async claim(runId: string): Promise<DurableRun | null> {
    let claimed: DurableRun | null = null;
    this.transaction(() => {
      const row = this.db.prepare(
        `SELECT state_json FROM runs WHERE run_id = ? AND lifecycle = 'active'`,
      ).get(runId);
      if (!row) return;
      const run = parseRunSnapshot(row.state_json);
      run.generation++;
      const unknownActionIds: string[] = [];
      const now = new Date().toISOString();
      for (const action of Object.values(run.actions)) {
        if (action.status !== 'dispatching' || hasToolResult(run, action)) continue;
        action.status = 'unknown';
        action.interruption = { reason: 'process_crash', detectedAt: now };
        action.updatedAt = now;
        unknownActionIds.push(action.id);
      }
      const payload = {
        generation: run.generation,
        ...(unknownActionIds.length > 0 ? { unknownActionIds } : {}),
      };
      claimed = this.writeMutation(run, 'RECOVERY_CLAIMED', payload);
    });
    const committed = claimed as DurableRun | null;
    if (committed) {
      const unknownActionIds = Object.values(committed.actions)
        .filter((action) => action.status === 'unknown')
        .map((action) => action.id);
      logCheckpoint(committed, 'RECOVERY_CLAIMED', {
        ...(unknownActionIds.length > 0 ? { unknownActionIds } : {}),
      });
    }
    return committed ? cloneRunSnapshot(committed) : null;
  }

  /**
   * 以 SQLite write transaction 把 claim 校验和短外部投影放进同一个 fencing 窗口。
   *
   * @param claim - 调用者当前持有的 Run generation。
   * @param operation - 只接受 fenced claim 的短外部投影；不得重入 RunStore。
   * @returns 外部投影的原始结果。
   * @remarks transaction 不会回滚已经追加到外部存储的记录；该记录必须自带稳定 ID，
   * 让后续 owner 在进程崩溃后复用。回调期间新的 `/resume` claim 会等待或失败。
   */
  async withClaimFence<T>(
    claim: RunClaim,
    operation: (fencedClaim: FencedRunClaim) => Promise<T>,
  ): Promise<T> {
    let active = false;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      active = true;
      this.ownedActiveRun(claim);
      const result = await operation(claim as FencedRunClaim);
      this.db.exec('COMMIT');
      active = false;
      return result;
    } catch (error) {
      if (active) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
        }
      }
      if (error instanceof RunCheckpointError) throw error;
      throw new RunCheckpointError(
        `Run claim fence failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async recordRecoveryObservation(
    claim: RunClaim,
    observation: RecoveryObservationInput,
  ): Promise<DurableRun> {
    return this.mutate(claim, 'RECOVERY_OBSERVATION', (run, now) => {
      const invalidations = observation.effectInvalidations ?? [];
      const seen = new Set<string>();
      for (const invalidation of invalidations) {
        if (seen.has(invalidation.actionId)) {
          throw transitionError(run, `recovery repeats Action ${invalidation.actionId}`);
        }
        seen.add(invalidation.actionId);
        const action = run.actions[invalidation.actionId];
        if (
          !action
          || action.status !== 'verified'
          || !hasToolResult(run, action)
          || action.effectInvalidation
        ) {
          throw transitionError(
            run,
            `Action ${invalidation.actionId} cannot invalidate its verified page effect`,
          );
        }
        action.effectInvalidation = {
          detectedAt: now,
          summary: invalidation.summary,
        };
        action.updatedAt = now;
      }
      run.recoveryObservation = {
        url: observation.url,
        snapshot: observation.snapshot,
      };
      // 已确认替换的浏览器状态开启新观察 epoch；保留旧页面 fact 会把恢复后的新读误判为停滞。
      if (invalidations.length > 0) run.progress = emptyDurableProgress();
      return {
        url: observation.url,
        snapshot: observation.snapshot,
        invalidatedActionIds: invalidations.map((item) => item.actionId),
      };
    });
  }

  async chargeBudget(claim: RunClaim, charge: RunBudgetCharge): Promise<DurableRun> {
    return this.mutate(claim, 'RUN_BUDGET_CHARGED', (run) => {
      applyRunBudgetCharge(run, charge);
      return { charge, usage: run.budget.usage };
    });
  }

  async markModelStarted(claim: RunClaim, round: number): Promise<DurableRun> {
    return this.mutate(
      claim,
      'MODEL_STARTED',
      (run) => startModelCheckpoint(run, round),
    );
  }

  async commitModel(
    claim: RunClaim,
    round: number,
    response: import('../../runtime/llm/types.js').LlmResponse,
    toolsetDigest: string,
    capabilityBindings: RunCapabilityBinding[],
    plan: DurableActionPlan,
    budgetCharge: RunBudgetCharge,
  ): Promise<DurableRun> {
    return this.mutate(
      claim,
      modelCheckpointEventType(plan),
      (run, now) => commitModelCheckpoint(run, now, {
        round,
        response,
        toolsetDigest,
        capabilityBindings,
        plan,
        budgetCharge,
      }),
    );
  }

  async provideUserInput(
    claim: RunClaim,
    requestId: string,
    answer: string,
  ): Promise<DurableRun> {
    return this.mutate(claim, 'USER_INPUT_RECEIVED', (run, now) => {
      const wait = run.wait;
      if (wait?.kind !== 'user_input' || wait.requestId !== requestId) {
        throw transitionError(run, `user input ${requestId} is not the active wait`);
      }
      const checkpoint = dispatchModelRound(run, wait.round);
      if (
        checkpoint.plan?.kind !== 'input_request'
        || checkpoint.plan.toolCallId !== wait.toolCallId
      ) {
        throw transitionError(run, `user input ${requestId} has no matching normalized plan`);
      }
      if (checkpoint.toolResults[wait.toolCallId]) {
        throw transitionError(run, `user input ${requestId} was already supplied`);
      }
      const normalizedAnswer = answer.trim();
      if (!normalizedAnswer) {
        throw transitionError(run, `user input ${requestId} has an empty answer`);
      }
      checkpoint.toolResults[wait.toolCallId] = {
        content: `The user answered the requested question:\n${normalizedAnswer}`,
        completedAt: now,
      };
      delete run.wait;
      run.phase = 'ready_for_model';
      run.round = wait.round + 1;
      return {
        logicalStepId: `input:${wait.round}:${wait.toolCallId}`,
        eventRound: wait.round,
        requestId,
        toolCallId: wait.toolCallId,
      };
    });
  }

  async markToolStarted(
    claim: RunClaim,
    round: number,
    callId: string,
  ): Promise<DurableRun> {
    return this.mutate(
      claim,
      'TOOL_STARTED',
      (run) => startToolCheckpoint(run, round, callId),
    );
  }

  async suppressDuplicateReads(
    claim: RunClaim,
    round: number,
  ): Promise<DurableRun> {
    return this.mutate(
      claim,
      'DUPLICATE_READS_SUPPRESSED',
      (run, now) => suppressDuplicateReadCheckpoints(run, now, round),
    );
  }

  async prepareAction(
    claim: RunClaim,
    input: PrepareActionInput,
  ): Promise<DurableRun> {
    return this.mutate(claim, (run) => {
      const action = actionForTool(run, input.round, input.toolCallId);
      if (action?.duplicateOf) return 'ACTION_DUPLICATE_REJECTED';
      return run.wait ? 'ACTION_APPROVAL_REQUESTED' : 'ACTION_AUTHORIZED_BY_POLICY';
    }, (run, now) => {
      const checkpoint = activeModelRound(run, input.round);
      if (!checkpoint.response.toolCalls.some((call) => call.id === input.toolCallId)) {
        throw transitionError(run, `action tool call ${input.toolCallId} is not in round ${input.round}`);
      }
      if (
        checkpoint.plan
        && (
          checkpoint.plan.kind !== 'actions'
          || checkpoint.plan.actions.find((action) => action.callId === input.toolCallId)
            ?.contract.risk !== 'gated_write'
        )
      ) {
        throw transitionError(
          run,
          `tool call ${input.toolCallId} is not the gated write in its normalized plan`,
        );
      }
      const id = durableActionId(run.id, input.round, input.toolCallId);
      if (run.actions[id] || actionForTool(run, input.round, input.toolCallId)) {
        throw transitionError(run, `action ${id} is already prepared`);
      }
      if (run.wait) {
        throw transitionError(run, `run already waits for ${run.wait.kind}`);
      }
      const intentDigest = durableIntentDigest({
        verb: input.verb,
        pageDigest: input.pageDigest,
        ...(input.target ? { target: input.target } : {}),
        effect: input.reconciliation,
      });
      const duplicate = Object.values(run.actions).find((candidate) => (
        candidate.intentDigest === intentDigest
        && !candidate.effectInvalidation
        && (candidate.status === 'verified' || candidate.status === 'failed')
        && hasToolResult(run, candidate)
      ));
      if (duplicate) {
        const action: DurableAction = {
          id,
          round: input.round,
          toolCallId: input.toolCallId,
          verb: input.verb,
          purpose: input.purpose,
          status: 'intent_committed',
          pageDigest: input.pageDigest,
          ...(input.target ? { target: input.target } : {}),
          reconciliation: input.reconciliation,
          intentDigest,
          duplicateOf: duplicate.id,
          preparedAt: now,
          updatedAt: now,
        };
        run.actions[id] = action;
        return {
          logicalStepId: `action:${input.round}:${input.toolCallId}`,
          actionId: id,
          actionStatus: action.status,
          duplicateOf: duplicate.id,
          eventRound: input.round,
        };
      }
      const human = input.authorization.mode === 'human';
      if (human && !input.authorization.strength) {
        throw transitionError(run, `action ${id} has no human approval strength`);
      }
      const requestId = human
        ? durableApprovalRequestId(
            id,
            intentDigest,
            input.authorization.payloadDigest,
            input.authorization.presentationDigest,
          )
        : undefined;
      const action: DurableAction = {
        id,
        round: input.round,
        toolCallId: input.toolCallId,
        verb: input.verb,
        purpose: input.purpose,
        status: human ? 'awaiting_approval' : 'authorized',
        pageDigest: input.pageDigest,
        ...(input.target ? { target: input.target } : {}),
        reconciliation: input.reconciliation,
        intentDigest,
        authorization: human
          ? {
              mode: 'human',
              status: 'pending',
              permissionLevel: input.authorization.permissionLevel,
              strength: input.authorization.strength!,
              sensitivity: input.authorization.sensitivity,
              ...(input.authorization.sensitivityReason
                ? { sensitivityReason: input.authorization.sensitivityReason }
                : {}),
              payloadDigest: input.authorization.payloadDigest,
              presentationDigest: input.authorization.presentationDigest,
              requestId: requestId!,
              requestedAt: now,
            }
          : {
              mode: 'auto',
              status: 'approved',
              permissionLevel: input.authorization.permissionLevel,
              sensitivity: input.authorization.sensitivity,
              ...(input.authorization.sensitivityReason
                ? { sensitivityReason: input.authorization.sensitivityReason }
                : {}),
              payloadDigest: input.authorization.payloadDigest,
              presentationDigest: input.authorization.presentationDigest,
              authorizedAt: now,
            },
        preparedAt: now,
        updatedAt: now,
      };
      run.actions[id] = action;
      if (requestId) {
        run.wait = {
          kind: 'approval',
          actionId: id,
          requestId,
          since: now,
        };
      }
      return {
        logicalStepId: `action:${input.round}:${input.toolCallId}`,
        actionId: id,
        actionStatus: action.status,
        ...(requestId ? { requestId } : {}),
        eventRound: input.round,
      };
    });
  }

  async authorizeAction(
    claim: RunClaim,
    actionId: string,
    requestId: string,
  ): Promise<DurableRun> {
    return this.decideActionApproval(claim, actionId, requestId, { kind: 'approved' });
  }

  async rejectAction(
    claim: RunClaim,
    actionId: string,
    requestId: string,
    result: RejectActionInput,
  ): Promise<DurableRun> {
    return this.decideActionApproval(
      claim,
      actionId,
      requestId,
      { kind: 'rejected', result },
    );
  }

  async resolveCompletion(
    claim: RunClaim,
    candidateId: string,
    decision:
      | { status: 'verified'; permit: CompletionPermit }
      | { status: 'rejected'; reason: string },
  ): Promise<DurableRun> {
    return this.mutate(
      claim,
      decision.status === 'verified' ? 'COMPLETION_VERIFIED' : 'COMPLETION_REJECTED',
      (run, now) => {
        const candidate = run.completion;
        if (!candidate || candidate.id !== candidateId || candidate.status !== 'checking') {
          throw transitionError(run, `completion candidate ${candidateId} is not checking`);
        }
        if (run.wait) {
          throw transitionError(run, `cannot resolve completion while waiting for ${run.wait.kind}`);
        }
        const checkpoint = dispatchModelRound(run, candidate.round);
        if (decision.status === 'verified') {
          const problem = completionPermitProblem(run, candidate, claim, decision.permit);
          if (problem) throw transitionError(run, `completion permit is invalid: ${problem}`);
          const permit = decision.permit;
          if (permit.witness) {
            candidate.witness = {
              ...permit.witness,
              generation: claim.generation,
              observedAt: now,
            };
          }
          candidate.permit = {
            digest: permit.digest,
            runId: permit.runId,
            generation: permit.generation,
            candidateId: permit.candidateId,
            outcome: permit.outcome,
            evidenceIds: [...permit.evidenceIds],
            actionIds: [...permit.actionIds],
            ...(permit.witnessDigest ? { witnessDigest: permit.witnessDigest } : {}),
            issuedAt: now,
          };
        }
        candidate.status = decision.status;
        candidate.resolvedAt = now;
        if (decision.status === 'rejected') {
          candidate.reason = decision.reason;
          delete candidate.witness;
          delete candidate.permit;
        }

        if (candidate.toolCallId) {
          const callId = candidate.toolCallId;
          if (checkpoint.toolResults[callId]) {
            throw transitionError(run, `completion tool call ${callId} is already completed`);
          }
          checkpoint.toolResults[callId] = {
            content: decision.status === 'verified' ? 'acknowledged' : decision.reason,
            completedAt: now,
            ...(decision.status === 'rejected' ? { synthetic: true } : {}),
            ...(decision.status === 'verified'
              ? { completion: { outcome: candidate.outcome, summary: candidate.summary } }
              : {}),
          };
          completeSiblingCalls(
            checkpoint,
            now,
            decision.status === 'verified'
              ? 'This tool call was not executed because the Completion Gate ended the run.'
              : 'This tool call was not executed because the completion check ended this dispatch.',
          );
        } else if (checkpoint.response.toolCalls.length > 0) {
          throw transitionError(run, 'an implicit completion candidate has tool calls');
        }

        const progress = recordDurableRoundProgress(run, checkpoint, now);

        if (decision.status === 'verified') {
          run.phase = 'projecting_session';
          run.pendingTerminal = {
            resolution: candidate.outcome === 'done'
              ? { kind: 'succeeded', summary: candidate.summary }
              : {
                  kind: 'blocked',
                  code: 'model_reported_external_blocker',
                  summary: candidate.summary,
                },
          };
        } else {
          run.phase = 'ready_for_model';
          run.round = candidate.round + 1;
          applyProgressStop(run, now);
        }
        return {
          logicalStepId: `completion:${candidate.round}:${candidate.toolCallId ?? 'model'}`,
          candidateId,
          completionStatus: decision.status,
          progress: progressPayload(run, progress),
          eventRound: candidate.round,
          ...(decision.status === 'rejected' ? { reason: decision.reason } : {}),
          ...(decision.status === 'verified'
            ? {
                permit: candidate.permit,
                witness: candidate.witness ?? null,
              }
            : {}),
        };
      },
    );
  }

  /** 同一 request 的同一决定无操作返回；相反决定永远不能覆盖既有事实。 */
  private async decideActionApproval(
    claim: RunClaim,
    actionId: string,
    requestId: string,
    decision:
      | { kind: 'approved' }
      | { kind: 'rejected'; result: RejectActionInput },
  ): Promise<DurableRun> {
    let committed: DurableRun | undefined;
    let idempotent = false;
    let payload: Record<string, unknown> = {};
    this.transaction(() => {
      const run = this.ownedActiveRun(claim);
      const action = run.actions[actionId];
      const authorization = action?.authorization;
      if (
        !action
        || authorization?.mode !== 'human'
        || authorization.requestId !== requestId
      ) throw transitionError(run, `approval ${requestId} does not belong to action ${actionId}`);

      if (authorization.status !== 'pending') {
        const sameDecision = authorization.status === decision.kind;
        const completeRejection = decision.kind !== 'rejected'
          || (action.status === 'cancelled' && hasToolResult(run, action));
        if (!sameDecision || !completeRejection) {
          throw transitionError(
            run,
            `approval ${requestId} cannot change from ${authorization.status} to ${decision.kind}`,
          );
        }
        committed = run;
        idempotent = true;
        return;
      }

      if (
        action.status !== 'awaiting_approval'
        || run.wait?.kind !== 'approval'
        || run.wait.actionId !== actionId
        || run.wait.requestId !== requestId
      ) throw transitionError(run, `approval ${requestId} is not the active wait`);

      const now = new Date().toISOString();
      const checkpoint = activeModelRound(run, action.round);
      authorization.status = decision.kind;
      authorization.decidedAt = now;
      action.updatedAt = now;
      delete run.wait;
      let progress: DurableProgressRound | undefined;

      if (decision.kind === 'approved') {
        action.status = 'authorized';
      } else {
        if (checkpoint.toolResults[action.toolCallId]) {
          throw transitionError(run, `tool call ${action.toolCallId} is already completed`);
        }
        action.status = 'cancelled';
        action.auditRecorded = false;
        action.resolutionSummary = decision.result.summary;
        checkpoint.toolResults[action.toolCallId] = {
          content: decision.result.content,
          completedAt: now,
          synthetic: true,
        };
        run.trajectory = cloneTrajectory(decision.result.trajectory);
        if (checkpoint.response.toolCalls.every((call) => checkpoint.toolResults[call.id])) {
          run.phase = 'ready_for_model';
          run.round = action.round + 1;
          progress = recordDurableRoundProgress(run, checkpoint, now);
          applyProgressStop(run, now);
        }
      }

      payload = {
        logicalStepId: `action:${action.round}:${action.toolCallId}`,
        actionId,
        actionStatus: action.status,
        requestId,
        decision: decision.kind,
        eventRound: action.round,
        ...(decision.kind === 'rejected'
          ? { toolCallId: action.toolCallId, result: decision.result }
          : {}),
        ...(progress ? { progress: progressPayload(run, progress) } : {}),
      };
      committed = this.writeMutation(
        run,
        decision.kind === 'approved' ? 'ACTION_APPROVED' : 'ACTION_REJECTED',
        payload,
        now,
      );
    });
    if (!committed) {
      throw new RunCheckpointError(`Run ${claim.runId} approval decision did not commit.`);
    }
    if (!idempotent) {
      logCheckpoint(
        committed,
        decision.kind === 'approved' ? 'ACTION_APPROVED' : 'ACTION_REJECTED',
        payload,
      );
    }
    return cloneRunSnapshot(committed);
  }

  async markActionDispatching(
    claim: RunClaim,
    actionId: string,
  ): Promise<DurableRun> {
    return this.mutate(claim, 'ACTION_DISPATCH_STARTED', (run, now) => {
      assertRunBudgetAvailable(run);
      const action = run.actions[actionId];
      if (!action || action.status !== 'authorized') {
        throw transitionError(run, `action ${actionId} cannot start dispatch`);
      }
      activeModelRound(run, action.round);
      action.status = 'dispatching';
      action.updatedAt = now;
      return {
        logicalStepId: `action:${action.round}:${action.toolCallId}`,
        actionId,
        actionStatus: 'dispatching',
        eventRound: action.round,
      };
    });
  }

  async markActionUnknown(
    claim: RunClaim,
    actionId: string,
    reason: DurableActionInterruptionReason,
  ): Promise<DurableRun> {
    return this.mutate(claim, 'ACTION_OUTCOME_UNKNOWN', (run, now) => {
      const action = run.actions[actionId];
      if (!action || action.status !== 'dispatching') {
        throw transitionError(run, `action ${actionId} cannot become unknown`);
      }
      activeModelRound(run, action.round);
      action.status = 'unknown';
      action.interruption = { reason, detectedAt: now };
      action.updatedAt = now;
      return {
        logicalStepId: `action:${action.round}:${action.toolCallId}`,
        actionId,
        actionStatus: 'unknown',
        interruptionReason: reason,
        eventRound: action.round,
      };
    });
  }

  async commitToolResult(
    claim: RunClaim,
    round: number,
    callId: string,
    result: CommitToolResultInput,
  ): Promise<DurableRun> {
    return this.mutate(
      claim,
      (run) => toolCheckpointEventType(run, round, callId),
      (run, now) => commitToolCheckpoint(run, now, { round, callId, result }),
    );
  }

  async prepareTerminal(
    claim: RunClaim,
    resolution: KernelTerminalResolution,
    pendingToolContent?: string,
  ): Promise<DurableRun> {
    return this.mutate(claim, 'RUN_TERMINAL_PREPARED', (run, now) => {
      if (run.completion?.status === 'checking') {
        throw transitionError(run, `cannot terminalize while completion ${run.completion.id} is checking`);
      }
      if (run.wait) {
        throw transitionError(run, `cannot terminalize while waiting for ${run.wait.kind}`);
      }
      assertTerminalResolution(run, resolution);
      const checkpoint = run.rounds.find((candidate) => candidate.round === run.round);
      if (checkpoint) {
        const missing = checkpoint.response.toolCalls.filter(
          (call) => !checkpoint.toolResults[call.id],
        );
        if (missing.length > 0 && !pendingToolContent) {
          throw transitionError(run, 'pending tool calls require an explicit terminal result');
        }
        for (const call of missing) {
          const action = actionForTool(run, checkpoint.round, call.id);
          if (action && !isResolvedAction(action.status)) {
            action.status = (
              action.status === 'intent_committed'
              || action.status === 'awaiting_approval'
              || action.status === 'authorized'
            )
              ? 'cancelled'
              : 'recovery_required';
            action.auditRecorded = false;
            action.resolutionSummary = pendingToolContent!;
            action.updatedAt = now;
          }
          checkpoint.toolResults[call.id] = {
            content: pendingToolContent!,
            completedAt: now,
            synthetic: true,
          };
        }
      }
      run.phase = 'projecting_session';
      run.pendingTerminal = { resolution: durableResolution(resolution) };
      return {
        resolution: run.pendingTerminal.resolution,
        pendingToolContent: pendingToolContent ?? null,
      };
    });
  }

  async completeProjection(claim: RunClaim): Promise<DurableRun> {
    return this.mutate(claim, terminalEventType, (run) => {
      if (run.phase !== 'projecting_session' || !run.pendingTerminal) {
        throw transitionError(run, 'cannot complete a session projection');
      }
      run.lifecycle = 'terminal';
      run.resolution = cloneDurableRunResolution(run.pendingTerminal.resolution);
      return { terminal: run.pendingTerminal };
    });
  }

  private mutate(
    claim: RunClaim,
    eventType: string | ((run: DurableRun) => string),
    operation: (run: DurableRun, now: string) => Record<string, unknown>,
  ): DurableRun {
    let committed: DurableRun | undefined;
    let payload: Record<string, unknown> = {};
    let resolvedEvent = '';
    this.transaction(() => {
      const run = this.ownedActiveRun(claim);
      const now = new Date().toISOString();
      payload = operation(run, now);
      resolvedEvent = typeof eventType === 'function' ? eventType(run) : eventType;
      committed = this.writeMutation(run, resolvedEvent, payload, now);
    });
    if (!committed) throw new RunCheckpointError(`Run ${claim.runId} checkpoint did not commit.`);
    logCheckpoint(committed, resolvedEvent, payload);
    return cloneRunSnapshot(committed);
  }

  /**
   * 返回 claim 当前拥有的 active Run。
   *
   * @param claim - 需要重新校验的 Run generation。
   * @returns 与 claim 匹配的 active Run。
   * @remarks 调用方必须已经持有 SQLite transaction。
   */
  private ownedActiveRun(claim: RunClaim): DurableRun {
    const row = this.db.prepare(
      `SELECT state_json FROM runs WHERE run_id = ? AND lifecycle = 'active'`,
    ).get(claim.runId);
    if (!row) throw new RunCheckpointError(`Active run ${claim.runId} was not found.`);
    const run = parseRunSnapshot(row.state_json);
    if (run.generation !== claim.generation) {
      throw new RunCheckpointError(`Run ${claim.runId} is owned by a newer recovery generation.`);
    }
    return run;
  }

  private writeMutation(
    run: DurableRun,
    eventType: string,
    payload: Record<string, unknown>,
    now = new Date().toISOString(),
  ): DurableRun {
    run.lastEventSeq++;
    run.updatedAt = now;
    const updated = this.db.prepare(
      `UPDATE runs
       SET status = ?, lifecycle = ?, resolution_kind = ?, phase = ?, round = ?, generation = ?, state_json = ?, updated_at = ?
       WHERE run_id = ?`,
    ).run(
      databaseRunStatus(run),
      run.lifecycle,
      run.resolution?.kind ?? null,
      run.phase,
      run.round,
      run.generation,
      JSON.stringify(run),
      now,
      run.id,
    );
    if (Number(updated.changes) !== 1) {
      throw new RunCheckpointError(`Run ${run.id} checkpoint lost its owner.`);
    }
    this.insertEvent(run, eventType, payload, now);
    return run;
  }

  private insertEvent(
    run: DurableRun,
    eventType: string,
    payload: Record<string, unknown>,
    now = run.updatedAt,
  ): void {
    this.db.prepare(
      `INSERT INTO run_events(run_id, sequence, event_type, round, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      run.id,
      run.lastEventSeq,
      eventType,
      eventRound(run, payload),
      JSON.stringify(payload),
      now,
    );
  }

  /** 为旧 Run 数据库增加正交生命周期与结果索引；state_json 仍是完整事实源。 */
  private ensureRunResolutionColumns(): void {
    const columns = this.db.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>;
    const names = new Set(columns.map((column) => column.name));
    if (!names.has('lifecycle')) {
      this.db.exec(
        "ALTER TABLE runs ADD COLUMN lifecycle TEXT NOT NULL DEFAULT 'active' "
        + "CHECK (lifecycle IN ('active', 'terminal'))",
      );
      this.db.exec(
        "UPDATE runs SET lifecycle = CASE WHEN status = 'active' THEN 'active' ELSE 'terminal' END",
      );
    }
    if (!names.has('resolution_kind')) {
      this.db.exec(
        "ALTER TABLE runs ADD COLUMN resolution_kind TEXT "
        + "CHECK (resolution_kind IS NULL OR resolution_kind IN "
        + "('responded', 'succeeded', 'blocked', 'outcome_unknown', 'failed', 'cancelled'))",
      );
      this.db.exec(`
        UPDATE runs
        SET resolution_kind = CASE status
          WHEN 'completed' THEN 'succeeded'
          WHEN 'blocked' THEN 'blocked'
          WHEN 'aborted' THEN 'cancelled'
          WHEN 'failed' THEN 'failed'
          ELSE NULL
        END
      `);
    }
    const schema = this.db.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'runs'",
    ).get() as { sql?: string } | undefined;
    if (names.has('resolution_kind') && !schema?.sql?.includes("'responded'")) {
      this.rebuildRunsWithRespondedResolution();
    }
    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS one_live_run_per_session
        ON runs(session_id) WHERE lifecycle = 'active'
    `);
  }

  /** 扩展旧 SQLite CHECK；显式列复制保留所有 Run 事实与外键目标名。 */
  private rebuildRunsWithRespondedResolution(): void {
    this.db.exec('PRAGMA foreign_keys = OFF');
    try {
      this.transaction(() => {
        this.db.exec(`
          CREATE TABLE runs_with_responded (
            run_id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('active', 'completed', 'blocked', 'aborted', 'failed')),
            lifecycle TEXT NOT NULL DEFAULT 'active' CHECK (lifecycle IN ('active', 'terminal')),
            resolution_kind TEXT CHECK (resolution_kind IS NULL OR resolution_kind IN ('responded', 'succeeded', 'blocked', 'outcome_unknown', 'failed', 'cancelled')),
            phase TEXT NOT NULL CHECK (phase IN ('ready_for_model', 'model_in_flight', 'dispatching_tools', 'projecting_session')),
            round INTEGER NOT NULL CHECK (round >= 1),
            generation INTEGER NOT NULL CHECK (generation >= 1),
            state_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          INSERT INTO runs_with_responded (
            run_id, session_id, status, lifecycle, resolution_kind, phase, round, generation,
            state_json, created_at, updated_at
          )
          SELECT
            run_id, session_id, status, lifecycle, resolution_kind, phase, round, generation,
            state_json, created_at, updated_at
          FROM runs;
          DROP TABLE runs;
          ALTER TABLE runs_with_responded RENAME TO runs;
          CREATE UNIQUE INDEX one_active_run_per_session
            ON runs(session_id) WHERE status = 'active';
        `);
      });
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON');
    }
  }

  private transaction<T>(operation: () => T): T {
    let active = false;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      active = true;
      const result = operation();
      this.db.exec('COMMIT');
      active = false;
      return result;
    } catch (error) {
      if (active) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
        }
      }
      if (error instanceof RunCheckpointError) throw error;
      throw new RunCheckpointError(
        `Run checkpoint failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}


function completionPermitProblem(
  run: DurableRun,
  candidate: NonNullable<DurableRun['completion']>,
  claim: RunClaim,
  permit: CompletionPermit,
): string | undefined {
  if (!isCompletionPermit(permit)) return 'it was not issued by Completion Gate';
  const actionIds = Object.values(run.actions)
    .sort((left, right) => left.round - right.round || left.id.localeCompare(right.id))
    .map((action) => action.id);
  if (
    permit.runId !== run.id
    || permit.generation !== claim.generation
    || permit.candidateId !== candidate.id
    || permit.outcome !== candidate.outcome
    || !sameOrderedStrings(permit.evidenceIds, candidate.evidenceIds)
    || !sameOrderedStrings(permit.actionIds, actionIds)
  ) return 'its Run, owner, candidate, evidence, or Action binding does not match';

  const binding = {
    runId: permit.runId,
    generation: permit.generation,
    candidateId: permit.candidateId,
    outcome: permit.outcome,
    evidenceIds: [...permit.evidenceIds],
    actionIds: [...permit.actionIds],
    ...(permit.witnessDigest ? { witnessDigest: permit.witnessDigest } : {}),
  };
  if (completionPermitDigest(binding) !== permit.digest) {
    return 'its digest does not match the frozen binding';
  }

  if (candidate.outcome === 'blocked') {
    return permit.witness || permit.witnessDigest
      ? 'a blocked candidate cannot carry a success witness'
      : undefined;
  }
  const witness = permit.witness;
  if (!witness || !permit.witnessDigest) return 'a success candidate has no live witness';
  if (
    !isDurableFactDigest(witness.urlDigest)
    || !isDurableFactDigest(witness.structureDigest)
    || completionWitnessDigest(witness) !== permit.witnessDigest
    || !sameOrderedStrings(witness.evidenceIds, candidate.evidenceIds)
    || !sameOrderedStrings(
      witness.actionIds,
      completionEffectFrontier(run).map((action) => action.id),
    )
  ) return 'its live witness does not match task evidence or the final effect frontier';
  return undefined;
}

function assertTerminalResolution(
  run: DurableRun,
  resolution: KernelTerminalResolution,
): void {
  const pendingActionIds = pendingSideEffectActionIds(run);
  if (resolution.kind === 'outcome_unknown') {
    if (!isKernelOutcomeUnknownResolution(resolution)) {
      throw transitionError(run, 'OUTCOME_UNKNOWN was not issued by Kernel reconciliation');
    }
    const supplied = [...new Set(resolution.actionIds)].sort();
    if (!sameOrderedStrings(supplied, pendingActionIds)) {
      throw transitionError(
        run,
        'OUTCOME_UNKNOWN does not exactly bind every pending side-effect Action',
      );
    }
    return;
  }
  if (pendingActionIds.length > 0) {
    throw transitionError(
      run,
      `${resolution.kind} cannot hide pending side-effect Actions ${pendingActionIds.join(', ')}`,
    );
  }
}

function durableResolution(resolution: KernelTerminalResolution): DurableRunResolution {
  return cloneDurableRunResolution(resolution);
}

/** 旧 status 列只服务兼容索引；任务结果以 lifecycle/resolution_kind/state_json 为准。 */
function databaseRunStatus(
  run: DurableRun,
): 'active' | 'completed' | 'blocked' | 'aborted' | 'failed' {
  if (run.lifecycle === 'active') return 'active';
  switch (run.resolution?.kind) {
    case 'responded':
    case 'succeeded':
      return 'completed';
    case 'blocked':
      return 'blocked';
    case 'cancelled':
      return 'aborted';
    case 'outcome_unknown':
    case 'failed':
    default:
      return 'failed';
  }
}

function terminalEventType(run: DurableRun): string {
  switch (run.pendingTerminal?.resolution.kind) {
    case 'responded':
      return 'RUN_RESPONDED';
    case 'succeeded':
      return 'RUN_SUCCEEDED';
    case 'blocked':
      return 'RUN_BLOCKED';
    case 'outcome_unknown':
      return 'RUN_OUTCOME_UNKNOWN';
    case 'cancelled':
      return 'RUN_CANCELLED';
    case 'failed':
    default:
      return 'RUN_FAILED';
  }
}

function logCheckpoint(
  run: DurableRun,
  event: string,
  payload: Record<string, unknown>,
): void {
  debugLog(`[run-checkpoint] ${JSON.stringify({
    runId: run.id,
    sequence: run.lastEventSeq,
    event,
    phase: run.phase,
    round: eventRound(run, payload),
    generation: run.generation,
    ...('logicalStepId' in payload ? { logicalStepId: payload.logicalStepId } : {}),
    ...('attempt' in payload ? { attempt: payload.attempt } : {}),
    ...('actionId' in payload ? { actionId: payload.actionId } : {}),
    ...('actionStatus' in payload ? { actionStatus: payload.actionStatus } : {}),
    ...('unknownActionIds' in payload ? { unknownActionIds: payload.unknownActionIds } : {}),
    ...('resolution' in payload ? { resolution: payload.resolution } : {}),
  })}`);
}

function eventRound(run: DurableRun, payload: Record<string, unknown>): number {
  return typeof payload.eventRound === 'number' && Number.isInteger(payload.eventRound)
    ? payload.eventRound
    : run.round;
}
