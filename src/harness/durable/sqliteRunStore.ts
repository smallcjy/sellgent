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
  durableCompletionId,
  durableTaskEvidenceId,
  isTaskEvidenceBrowserCommand,
  taskEvidenceMarker,
  type CompletionWitnessInput,
  type DurableTaskEvidence,
  type TaskEvidenceInput,
} from './completionState.js';
import { durableFactDigest, durableIntentDigest } from './effectContract.js';
import {
  durableActionPlanProblem,
  type DurableActionPlan,
  type DurablePlannedAction,
} from './actionPlan.js';
import {
  durableDuplicateReadCallIds,
  durableProgressStop,
  emptyDurableProgress,
  normalizeProgressFact,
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
  durableActionId,
  pendingSideEffectActionIds,
  durableUserInputRequestId,
  RunCheckpointError,
  type CommitToolResultInput,
  type CreateRunInput,
  type DurableAction,
  type DurableActionInterruptionReason,
  type DurableActionStatus,
  type DurableModelRound,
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
    return this.mutate(claim, 'MODEL_STARTED', (run) => {
      assertRunBudgetAvailable(run);
      if (
        run.round !== round
        || (run.phase !== 'ready_for_model' && run.phase !== 'model_in_flight')
        || run.rounds.some((item) => item.round === round)
      ) throw transitionError(run, `cannot start model round ${round}`);
      const key = String(round);
      const attempt = (run.modelAttempts[key] ?? 0) + 1;
      run.modelAttempts[key] = attempt;
      run.phase = 'model_in_flight';
      return { logicalStepId: `model:${round}`, eventRound: round, attempt };
    });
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
      plan.kind === 'rejected'
        ? 'PLAN_REJECTED'
        : plan.kind === 'semantic_response'
          ? 'MODEL_RESPONDED'
          : plan.kind === 'input_request'
            ? 'USER_INPUT_REQUESTED'
            : plan.kind === 'completion_request' || plan.kind === 'terminal'
              ? 'COMPLETION_CHECK_STARTED'
              : 'MODEL_COMPLETED',
      (run, now) => {
        if (
          run.round !== round
          || run.phase !== 'model_in_flight'
          || run.rounds.some((item) => item.round === round)
        ) throw transitionError(run, `cannot complete model round ${round}`);
        const planProblem = durableActionPlanProblem(response, plan);
        if (planProblem) {
          throw transitionError(run, `cannot commit normalized plan: ${planProblem}`);
        }
        applyRunBudgetCharge(run, budgetCharge);
        const checkpoint: DurableModelRound = {
          round,
          response,
          toolsetDigest,
          capabilityBindings,
          plan,
          toolResults: {},
        };
        run.rounds.push(checkpoint);
        run.phase = 'dispatching_tools';
        let progress: DurableProgressRound | undefined;
        if (plan.kind === 'semantic_response') {
          const pendingActionIds = pendingSideEffectActionIds(run);
          if (pendingActionIds.length > 0) {
            throw transitionError(
              run,
              `responded cannot hide pending side-effect Actions ${pendingActionIds.join(', ')}`,
            );
          }
          run.phase = 'projecting_session';
          run.pendingTerminal = {
            resolution: { kind: 'responded', summary: plan.summary },
          };
        } else if (plan.kind === 'completion_request' || plan.kind === 'terminal') {
          run.completion = {
            id: durableCompletionId(run.id, round, plan.toolCallId),
            round,
            source: plan.source,
            ...(plan.toolCallId ? { toolCallId: plan.toolCallId } : {}),
            outcome: plan.outcome,
            summary: plan.summary,
            evidenceIds: plan.kind === 'completion_request' ? [...plan.evidenceIds] : [],
            status: 'checking',
            requestedAt: now,
          };
        } else if (plan.kind === 'input_request') {
          if (run.wait) {
            throw transitionError(run, `cannot request input while waiting for ${run.wait.kind}`);
          }
          run.wait = {
            kind: 'user_input',
            requestId: durableUserInputRequestId(run.id, round, plan.toolCallId),
            round,
            toolCallId: plan.toolCallId,
            question: plan.question,
            ...(plan.context ? { context: plan.context } : {}),
            since: now,
          };
        } else if (plan.kind === 'rejected') {
          const content = rejectedPlanToolResult(plan);
          for (const call of response.toolCalls) {
            checkpoint.toolResults[call.id] = {
              content,
              completedAt: now,
              synthetic: true,
            };
          }
          run.phase = 'ready_for_model';
          run.round = round + 1;
          progress = recordDurableRoundProgress(run, checkpoint, now);
          applyProgressStop(run, now);
        }
        return {
          logicalStepId: `model:${round}`,
          eventRound: round,
          response,
          toolsetDigest,
          capabilityBindings,
          plan,
          completion: run.completion ?? null,
          ...(progress ? { progress: progressPayload(run, progress) } : {}),
          budgetCharge,
          budgetUsage: run.budget.usage,
        };
      },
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
    return this.mutate(claim, 'TOOL_STARTED', (run) => {
      assertRunBudgetAvailable(run);
      const checkpoint = activeModelRound(run, round);
      const call = checkpoint.response.toolCalls.find((candidate) => candidate.id === callId);
      if (!call) {
        throw transitionError(run, `tool call ${callId} does not belong to round ${round}`);
      }
      if (
        checkpoint.plan
        && (
          checkpoint.plan.kind !== 'actions'
          || !checkpoint.plan.actions.some((action) => action.callId === callId)
        )
      ) {
        throw transitionError(run, `tool call ${callId} is not executable in its normalized plan`);
      }
      if (checkpoint.toolResults[callId]) {
        throw transitionError(run, `tool call ${callId} is already completed`);
      }
      const key = toolStepKey(round, callId);
      const attempt = (run.toolAttempts[key] ?? 0) + 1;
      run.toolAttempts[key] = attempt;
      return {
        logicalStepId: `tool:${round}:${callId}`,
        eventRound: round,
        attempt,
        call,
      };
    });
  }

  async suppressDuplicateReads(
    claim: RunClaim,
    round: number,
  ): Promise<DurableRun> {
    return this.mutate(claim, 'DUPLICATE_READS_SUPPRESSED', (run, now) => {
      const checkpoint = activeModelRound(run, round);
      const callIds = durableDuplicateReadCallIds(run, checkpoint);
      if (callIds.length === 0) {
        throw transitionError(run, `round ${round} has no duplicate reads to suppress`);
      }
      for (const callId of callIds) {
        checkpoint.toolResults[callId] = {
          content:
            'This read was not dispatched because the same semantic read already ran twice '
            + 'in this Run. Use the existing facts or change the query or target.',
          completedAt: now,
          synthetic: true,
        };
      }
      let progress: DurableProgressRound | undefined;
      if (checkpoint.response.toolCalls.every((call) => checkpoint.toolResults[call.id])) {
        run.phase = 'ready_for_model';
        run.round = round + 1;
        progress = recordDurableRoundProgress(run, checkpoint, now);
        applyProgressStop(run, now);
      }
      return {
        logicalStepId: `duplicate-reads:${round}`,
        eventRound: round,
        callIds,
        ...(progress ? { progress: progressPayload(run, progress) } : {}),
      };
    });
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
    return this.mutate(claim, (run) => {
      const action = actionForTool(run, round, callId);
      return action?.authorization?.mode === 'human'
        && action.authorization.status === 'rejected'
        ? 'ACTION_REJECTED'
        : 'TOOL_COMPLETED';
    }, (run, now) => {
      const checkpoint = activeModelRound(run, round);
      const calls = checkpoint.response.toolCalls;
      if (!calls.some((call) => call.id === callId)) {
        throw transitionError(run, `tool call ${callId} does not belong to round ${round}`);
      }
      if (
        checkpoint.plan
        && (
          checkpoint.plan.kind !== 'actions'
          || !checkpoint.plan.actions.some((action) => action.callId === callId)
        )
      ) {
        throw transitionError(run, `tool call ${callId} cannot complete outside an action plan`);
      }
      if (checkpoint.toolResults[callId]) {
        throw transitionError(run, `tool call ${callId} is already completed`);
      }
      applyRunBudgetCharge(run, result.budgetCharge ?? {});
      const action = actionForTool(run, round, callId);
      if (action && !result.action) {
        throw transitionError(run, `action ${action.id} requires an explicit result`);
      }
      if (!action && result.action) {
        throw transitionError(run, `tool call ${callId} has no prepared action`);
      }
      if (action && result.action) {
        if (result.action.actionId !== action.id) {
          throw transitionError(run, `action result ${result.action.actionId} does not match ${action.id}`);
        }
        if (!canResolveAction(action.status, result.action.status)) {
          throw transitionError(
            run,
            `action ${action.id} cannot move from ${action.status} to ${result.action.status}`,
          );
        }
        const wasAwaitingApproval = action.status === 'awaiting_approval';
        action.status = result.action.status;
        if (
          wasAwaitingApproval
          && result.action.status === 'cancelled'
          && action.authorization?.mode === 'human'
        ) {
          action.authorization.status = 'rejected';
          action.authorization.decidedAt = now;
          if (
            run.wait?.kind === 'approval'
            && run.wait.actionId === action.id
            && run.wait.requestId === action.authorization.requestId
          ) delete run.wait;
        }
        action.auditRecorded = result.action.auditRecorded;
        action.resolutionSummary = result.action.summary;
        action.updatedAt = now;
      }
      const planned = checkpoint.plan?.kind === 'actions'
        ? checkpoint.plan.actions.find((candidate) => candidate.callId === callId)
        : undefined;
      let taskEvidence: DurableTaskEvidence | undefined;
      let content = result.content;
      if (result.taskEvidence) {
        const problem = taskEvidenceInputProblem(
          run,
          round,
          callId,
          planned,
          action,
          result,
        );
        if (problem) throw transitionError(run, `cannot commit task evidence: ${problem}`);
        const id = durableTaskEvidenceId(run.id, round, callId);
        taskEvidence = {
          id,
          kind: result.taskEvidence.kind,
          round,
          toolCallId: callId,
          observedAt: now,
          observationDigest: durableFactDigest(normalizeProgressFact(result.content)),
          urlDigest: result.taskEvidence.urlDigest,
          structureDigest: result.taskEvidence.structureDigest,
          ...(result.taskEvidence.kind === 'browser_observation'
            ? { command: [...result.taskEvidence.command] }
            : { actionId: result.taskEvidence.actionId }),
        };
        content = `${content}\n\n${taskEvidenceMarker(id)}`;
      }
      checkpoint.toolResults[callId] = {
        content,
        completedAt: now,
        ...(result.evidencePack ? { evidencePack: result.evidencePack } : {}),
        ...(taskEvidence ? { taskEvidence } : {}),
        ...(result.synthetic ? { synthetic: true } : {}),
      };
      run.trajectory = cloneTrajectory(result.trajectory);
      let roundClosed = false;

      if (result.action?.status === 'recovery_required') {
        completeSiblingCalls(
          checkpoint,
          now,
          'This tool call was not executed because an earlier write requires recovery.',
        );
        const actionIds = pendingSideEffectActionIds(run);
        if (actionIds.length === 0) {
          throw transitionError(run, 'recovery-required result has no pending side-effect Action');
        }
        run.phase = 'projecting_session';
        run.pendingTerminal = {
          resolution: {
            kind: 'outcome_unknown',
            code: 'unreconciled_side_effect',
            summary: result.action.summary,
            actionIds: actionIds as [string, ...string[]],
          },
        };
        roundClosed = true;
      } else if (calls.every((call) => checkpoint.toolResults[call.id])) {
        run.phase = 'ready_for_model';
        run.round = round + 1;
        roundClosed = true;
      }
      const progress = roundClosed
        ? recordDurableRoundProgress(run, checkpoint, now)
        : undefined;
      if (progress && run.phase === 'ready_for_model') applyProgressStop(run, now);

      return {
        logicalStepId: `tool:${round}:${callId}`,
        eventRound: round,
        callId,
        ...(result.action
          ? {
              actionId: result.action.actionId,
              actionStatus: result.action.status,
            }
          : {}),
        ...(progress ? { progress: progressPayload(run, progress) } : {}),
        ...(result.budgetCharge
          ? { budgetCharge: result.budgetCharge, budgetUsage: run.budget.usage }
          : {}),
        result: checkpoint.toolResults[callId],
      };
    });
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

function cloneTrajectory(
  trajectory: CommitToolResultInput['trajectory'],
): CommitToolResultInput['trajectory'] {
  return JSON.parse(JSON.stringify(trajectory)) as CommitToolResultInput['trajectory'];
}

function activeModelRound(run: DurableRun, round: number): DurableModelRound {
  if (run.completion?.status === 'checking') {
    throw transitionError(run, `completion ${run.completion.id} must resolve before tool dispatch`);
  }
  return dispatchModelRound(run, round);
}

/** 返回处于工具分发 phase 的模型 checkpoint；completion resolver 是唯一允许的子游标调用方。 */
function dispatchModelRound(run: DurableRun, round: number): DurableModelRound {
  if (run.phase !== 'dispatching_tools' || run.round !== round) {
    throw transitionError(run, `round ${round} is not dispatching tools`);
  }
  const checkpoint = run.rounds.find((candidate) => candidate.round === round);
  if (!checkpoint) throw transitionError(run, `round ${round} has no model checkpoint`);
  return checkpoint;
}

function actionForTool(
  run: DurableRun,
  round: number,
  toolCallId: string,
): DurableAction | undefined {
  return Object.values(run.actions).find(
    (action) => action.round === round && action.toolCallId === toolCallId,
  );
}

function hasToolResult(run: DurableRun, action: DurableAction): boolean {
  return Boolean(
    run.rounds.find((round) => round.round === action.round)?.toolResults[action.toolCallId],
  );
}

function canResolveAction(
  from: DurableActionStatus,
  to: Extract<DurableActionStatus, 'verified' | 'failed' | 'cancelled' | 'recovery_required'>,
): boolean {
  if (from === 'intent_committed') return to === 'cancelled' || to === 'recovery_required';
  if (from === 'awaiting_approval' || from === 'authorized') {
    return to === 'cancelled' || to === 'recovery_required';
  }
  return (from === 'dispatching' || from === 'unknown') && isResolvedAction(to);
}

function isResolvedAction(status: DurableActionStatus): boolean {
  return status === 'verified'
    || status === 'failed'
    || status === 'cancelled'
    || status === 'recovery_required';
}

function completeSiblingCalls(
  checkpoint: DurableModelRound,
  now: string,
  content: string,
): void {
  for (const call of checkpoint.response.toolCalls) {
    if (checkpoint.toolResults[call.id]) continue;
    checkpoint.toolResults[call.id] = {
      content,
      completedAt: now,
      synthetic: true,
    };
  }
}

function rejectedPlanToolResult(
  plan: Extract<DurableActionPlan, { kind: 'rejected' }>,
): string {
  return `PLAN_REJECTED (${plan.code}): ${plan.message} `
    + 'No tool call in this model response was executed. Submit one corrected plan.';
}

function toolStepKey(round: number, callId: string): string {
  return `${round}:${callId}`;
}

function transitionError(run: DurableRun, message: string): RunCheckpointError {
  return new RunCheckpointError(
    `Run ${run.id} ${message} from ${run.lifecycle}/${run.phase} at round ${run.round}.`,
  );
}

function progressPayload(run: DurableRun, round: DurableProgressRound): Record<string, unknown> {
  return {
    observedFactDigests: [...round.observedFactDigests],
    novelFactDigests: [...round.novelFactDigests],
    attemptDigest: round.attemptDigest,
    frontierDigest: round.frontierDigest,
    consecutiveNoProgressRounds: run.progress.consecutiveNoProgressRounds,
    ...(run.progress.terminal ? { terminal: { ...run.progress.terminal } } : {}),
  };
}

function applyProgressStop(run: DurableRun, detectedAt: string): void {
  const stop = durableProgressStop(run.progress);
  if (!stop) return;
  run.progress.terminal = {
    reason: stop.reason,
    round: stop.round,
    detectedAt,
  };
  run.phase = 'projecting_session';
  run.pendingTerminal = {
    resolution: {
      kind: 'failed',
      code: stop.reason,
      summary: stop.summary,
    },
  };
}

function taskEvidenceInputProblem(
  run: DurableRun,
  round: number,
  callId: string,
  planned: DurablePlannedAction | undefined,
  action: DurableAction | undefined,
  result: CommitToolResultInput,
): string | undefined {
  const evidence = result.taskEvidence;
  if (!evidence) return undefined;
  if (result.synthetic) return 'synthetic tool results cannot be evidence';
  if (!planned) return 'the tool call has no executable normalized action';
  if (
    !isDurableFactDigest(evidence.urlDigest)
    || !isDurableFactDigest(evidence.structureDigest)
    || !normalizeProgressFact(result.content)
  ) return 'the evidence has no valid external observation digest';

  if (evidence.kind === 'browser_observation') {
    if (
      action
      || result.action
      || planned.invocation.kind !== 'browser'
      || !isTaskEvidenceBrowserCommand(evidence.command)
      || !sameOrderedStrings(evidence.command, planned.invocation.command)
    ) return 'browser evidence is not bound to the persisted read invocation';
    return undefined;
  }

  const expectedId = durableActionId(run.id, round, callId);
  if (
    !action
    || action.id !== expectedId
    || evidence.actionId !== expectedId
    || result.action?.status !== 'verified'
    || result.action.auditRecorded !== true
    || action.status !== 'verified'
    || action.auditRecorded !== true
  ) return 'Action evidence is not bound to a verified and audited durable Action';
  return undefined;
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
