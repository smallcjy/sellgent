import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { appendFile, mkdir, readdir, readFile, rename, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { debugLog } from '../../runtime/logging/debug.js';
import { durableApprovalRequestId } from '../approval/contract.js';
import { completionEffectFrontier } from '../durable/completionFrontier.js';
import {
  isCompletionPermit,
  type CompletionPermit,
} from '../durable/completionGate.js';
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
} from '../durable/completionState.js';
import { durableFactDigest, durableIntentDigest } from '../durable/effectContract.js';
import {
  durableActionPlanProblem,
  type DurableActionPlan,
  type DurablePlannedAction,
} from '../durable/actionPlan.js';
import {
  durableDuplicateReadCallIds,
  durableProgressStop,
  emptyDurableProgress,
  normalizeProgressFact,
  recordDurableRoundProgress,
  type DurableProgressRound,
} from '../durable/progressState.js';
import { isKernelOutcomeUnknownResolution } from '../durable/runResolution.js';
import {
  durableActionId,
  exhaustedRunBudget,
  pendingSideEffectActionIds,
  durableUserInputRequestId,
  RunBudgetExceededError,
  RunCheckpointError,
  type CommitToolResultInput,
  type CreateRunInput,
  type DurableAction,
  type DurableActionInterruptionReason,
  type DurableActionStatus,
  type DurableModelRound,
  type DurableRun,
  type DurableRunBudgetLimits,
  type DurableRunMeta,
  type DurableRunResolution,
  type DurableToolResult,
  type FencedRunClaim,
  type KernelTerminalResolution,
  type PrepareActionInput,
  type RecoveryObservationInput,
  type RejectActionInput,
  type RunBudgetCharge,
  type RunCapabilityBinding,
  type RunClaim,
  type RunStore,
  type SessionHandle,
  type SessionMeta,
  type SessionStore,
} from './sessionStore.js';
import { dropTrailingIncompleteTurn } from './historyRepair.js';
import { splitTurns } from './tokenEstimate.js';

/** 派生展示名允许保留的最大字符数。 */
const DERIVED_NAME_MAX_CHARS = 60;

/**
 * 以单消息单行的 JSONL 文件保存具名会话，每个会话拥有独立文件。
 *
 * 会话文件是唯一事实源，列表元信息按需扫描派生，避免中央索引与 transcript 漂移。
 * 读取跳过 metadata、坏行和半写入尾行，再丢弃协议不完整的末尾回合；恢复不会改写原文件。
 * 首次访问可将旧单文件原子迁移为会话文件。实现假设单进程串行使用，不提供文件锁。
 */
export class JsonlSessionStore implements SessionStore {
  /** `append`/`load` 所属的会话；空值保留旧单文件调用语义。 */
  private activeId: string | null = null;
  private migrated = false;

  constructor(private readonly filePath: string) {}

  private get dir(): string {
    return dirname(this.filePath);
  }

  private sessionFile(id: string): string {
    return join(this.dir, `${id}.jsonl`);
  }

  /** 活跃会话路径；迁移或显式创建前回退到构造时的旧单文件路径。 */
  private get activeFile(): string {
    return this.activeId ? this.sessionFile(this.activeId) : this.filePath;
  }

  /** 生成不携带排序或时间语义的会话 id。 */
  private newId(): string {
    return randomUUID();
  }

  /**
   * 首次访问时把非空旧单文件原子迁移为会话文件。
   * 内存标记避免同一实例重复探测，旧路径消失则保证跨进程重复执行仍为无操作。
   */
  private async migrateIfNeeded(): Promise<void> {
    if (this.migrated) return;
    this.migrated = true;
    let exists: boolean;
    try {
      const s = await stat(this.filePath);
      exists = s.isFile() && s.size > 0;
    } catch {
      exists = false;
    }
    if (!exists) return;
    const id = this.newId();
    await mkdir(this.dir, { recursive: true });
    await rename(this.filePath, this.sessionFile(id));
    this.activeId = id;
  }

  async exists(): Promise<boolean> {
    await this.migrateIfNeeded();
    try {
      const s = await stat(this.activeFile);
      return s.isFile() && s.size > 0;
    } catch {
      return false;
    }
  }

  /**
   * 向活跃文件追加完整 JSON 行。未建立活跃 id 时沿用旧单文件路径，不会隐式创建 uuid 会话。
   */
  async append(messages: ChatCompletionMessageParam[]): Promise<void> {
    await this.migrateIfNeeded();
    if (messages.length === 0) return;
    await mkdir(this.dir, { recursive: true });
    const lines = messages.map((m) => JSON.stringify(m)).join('\n') + '\n';
    await appendFile(this.activeFile, lines, 'utf-8');
  }

  async appendRun(
    sessionId: string,
    runId: string,
    messages: ChatCompletionMessageParam[],
  ): Promise<void> {
    await this.migrateIfNeeded();
    if (messages.length === 0) return;
    await mkdir(this.dir, { recursive: true });
    const envelope = {
      __meta: 'run_transcript',
      runId,
      messages,
    };
    await appendFile(this.sessionFile(sessionId), JSON.stringify(envelope) + '\n', 'utf-8');
  }

  async load(): Promise<ChatCompletionMessageParam[] | null> {
    await this.migrateIfNeeded();
    return this.parseHistoryFile(this.activeFile);
  }

  /**
   * 尝试以时间戳重命名活跃文件，并始终清除当前活跃 id。
   * 文件缺失或重命名失败被视为可忽略的归档失败，不阻止调用方开始新会话。
   */
  async archive(): Promise<void> {
    await this.migrateIfNeeded();
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const path = this.activeFile;
      const archived = path.replace(/\.jsonl$/i, `.${stamp}.jsonl`);
      const target = archived === path ? `${path}.${stamp}` : archived;
      await rename(path, target);
    } catch {
    } finally {
      this.activeId = null;
    }
  }

  /**
   * 扫描目录派生列表：目录不可读时返回空列表，单文件访问失败时跳过该条目。
   * 可读但没有可解析消息的文件仍保留文件级元信息，回合数降级为 0。
   */
  async list(): Promise<SessionMeta[]> {
    await this.migrateIfNeeded();
    let files: string[];
    try {
      files = (await readdir(this.dir)).filter(
        (f) => f.endsWith('.jsonl') && f !== 'last.jsonl',
      );
    } catch {
      return [];
    }
    const metas: SessionMeta[] = [];
    for (const f of files) {
      try {
        const id = f.replace(/\.jsonl$/, '');
        const path = join(this.dir, f);
        const st = await stat(path);
        const msgs = await this.parseHistoryFile(path);
        const explicitName = await this.readSessionName(path);
        metas.push({
          id,
          name: explicitName ?? deriveName(msgs),
          turnCount: msgs ? splitTurns(msgs).length : 0,
          lastActiveAt: st.mtime.toISOString(),
        });
      } catch {
      }
    }
    return metas.sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt));
  }

  /**
   * 加载指定历史并在成功后切换活跃会话，使后续增量继续写入同一文件。
   * 读取失败不改变原活跃会话。
   */
  async loadById(
    id: string,
    excludeRunId?: string,
  ): Promise<ChatCompletionMessageParam[] | null> {
    const path = this.sessionFile(id);
    try {
      const file = await stat(path);
      if (!file.isFile()) {
        if (!excludeRunId) return null;
        this.activeId = id;
        return [];
      }
    } catch {
      if (!excludeRunId) return null;
      this.activeId = id;
      return [];
    }
    const msgs = await this.parseHistoryFile(path, excludeRunId);
    this.activeId = id;
    return msgs ?? [];
  }

  /**
   * 先完成旧文件迁移，再切换到新 id；未命名会话延迟到首次 append 才创建文件，
   * 具名会话则立即写入一条不参与模型历史的 metadata。
   */
  async create(name?: string): Promise<SessionHandle> {
    await this.migrateIfNeeded();
    const id = this.newId();
    this.activeId = id;
    if (name) {
      await mkdir(this.dir, { recursive: true });
      const metadata = { __meta: 'session_name', name };
      await appendFile(this.sessionFile(id), JSON.stringify(metadata) + '\n', 'utf-8');
    }
    return { id };
  }

  /** 读取不会进入模型历史的显式名称 metadata；缺失或损坏时交由调用方派生名称。 */
  private async readSessionName(path: string): Promise<string | null> {
    let raw: string;
    try {
      raw = await readFile(path, 'utf-8');
    } catch {
      return null;
    }
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      try {
        const parsed = JSON.parse(trimmed) as { __meta?: string; name?: string };
        if (parsed && typeof parsed === 'object' && parsed.__meta === 'session_name') {
          return typeof parsed.name === 'string' ? parsed.name : null;
        }
      } catch {
      }
    }
    return null;
  }

  /**
   * 逐行容错读取消息，并在内存中移除末尾协议不完整的回合。
   * metadata、坏行和半写入尾行不会进入 Session；缺失或没有完整用户回合时返回 `null`。
   */
  private async parseHistoryFile(
    path: string,
    excludeRunId?: string,
  ): Promise<ChatCompletionMessageParam[] | null> {
    let raw: string;
    try {
      raw = await readFile(path, 'utf-8');
    } catch {
      return null;
    }

    const msgs: ChatCompletionMessageParam[] = [];
    const projectedRuns = new Set<string>();
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      try {
        const parsed = JSON.parse(trimmed) as {
          __meta?: string;
          runId?: string;
          messages?: unknown[];
        } | ChatCompletionMessageParam;
        if (parsed && typeof parsed === 'object' && '__meta' in parsed) {
          if (
            parsed.__meta === 'run_transcript'
            && typeof parsed.runId === 'string'
            && parsed.runId !== excludeRunId
            && !projectedRuns.has(parsed.runId)
            && Array.isArray(parsed.messages)
            && parsed.messages.every(isModelMessage)
          ) {
            projectedRuns.add(parsed.runId);
            msgs.push(...parsed.messages as ChatCompletionMessageParam[]);
          }
          continue;
        }
        msgs.push(parsed as ChatCompletionMessageParam);
      } catch {
      }
    }

    if (msgs.length === 0) return null;
    const repaired = dropTrailingIncompleteTurn(msgs);
    if (repaired.every((m) => m.role === 'system')) return null;
    return repaired;
  }
}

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
        limits: cloneBudgetLimits(input.budget),
        usage: emptyBudgetUsage(),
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
    return cloneRun(run);
  }

  async get(runId: string): Promise<DurableRun | null> {
    try {
      const row = this.db.prepare('SELECT state_json FROM runs WHERE run_id = ?').get(runId);
      return row ? parseRun(row.state_json) : null;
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
        const run = parseRun(row.state_json);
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
      const run = parseRun(row.state_json);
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
    return committed ? cloneRun(committed) : null;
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
      applyBudgetCharge(run, charge);
      return { charge, usage: run.budget.usage };
    });
  }

  async markModelStarted(claim: RunClaim, round: number): Promise<DurableRun> {
    return this.mutate(claim, 'MODEL_STARTED', (run) => {
      assertBudgetAvailable(run);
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
        applyBudgetCharge(run, budgetCharge);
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
      assertBudgetAvailable(run);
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
    return cloneRun(committed);
  }

  async markActionDispatching(
    claim: RunClaim,
    actionId: string,
  ): Promise<DurableRun> {
    return this.mutate(claim, 'ACTION_DISPATCH_STARTED', (run, now) => {
      assertBudgetAvailable(run);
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
      applyBudgetCharge(run, result.budgetCharge ?? {});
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
      run.resolution = cloneResolution(run.pendingTerminal.resolution);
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
    return cloneRun(committed);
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
    const run = parseRun(row.state_json);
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

/**
 * 从首条用户消息确定性派生展示名，不调用模型，也不修改原始消息。
 * 没有用户消息时返回空串，由展示层决定兜底文案。
 */
function deriveName(msgs: ChatCompletionMessageParam[] | null): string {
  if (!msgs) return '';
  const firstUser = msgs.find((m) => m.role === 'user');
  if (!firstUser) return '';
  const text =
    typeof firstUser.content === 'string'
      ? firstUser.content
      : JSON.stringify(firstUser.content ?? '');
  return text.length > DERIVED_NAME_MAX_CHARS
    ? text.slice(0, DERIVED_NAME_MAX_CHARS) + '…'
    : text;
}

function isModelMessage(value: unknown): value is ChatCompletionMessageParam {
  return Boolean(
    value
    && typeof value === 'object'
    && 'role' in value
    && typeof value.role === 'string',
  );
}

function emptyBudgetUsage(): DurableRun['budget']['usage'] {
  return {
    activeTimeMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    providerTokens: 0,
    moneyMicrosUsd: 0,
    unmeteredModelCalls: 0,
  };
}

function cloneBudgetLimits(limits: DurableRunBudgetLimits): DurableRunBudgetLimits {
  return JSON.parse(JSON.stringify(limits)) as DurableRunBudgetLimits;
}

function applyBudgetCharge(run: DurableRun, charge: RunBudgetCharge): void {
  const activeTimeMs = charge.activeTimeMs ?? 0;
  if (!Number.isSafeInteger(activeTimeMs) || activeTimeMs < 0) {
    throw transitionError(run, 'budget charge has invalid active time');
  }
  const nextActiveTimeMs = run.budget.usage.activeTimeMs + activeTimeMs;
  if (!Number.isSafeInteger(nextActiveTimeMs)) {
    throw transitionError(run, 'active-time usage overflowed its durable counter');
  }
  run.budget.usage.activeTimeMs = nextActiveTimeMs;
  if (charge.providerUsage === null) {
    run.budget.usage.unmeteredModelCalls++;
    return;
  }
  const usage = charge.providerUsage;
  if (!usage) return;
  if (
    !Number.isSafeInteger(usage.inputTokens)
    || usage.inputTokens < 0
    || !Number.isSafeInteger(usage.outputTokens)
    || usage.outputTokens < 0
    || !Number.isSafeInteger(usage.totalTokens)
    || usage.inputTokens > usage.totalTokens - usage.outputTokens
  ) throw transitionError(run, 'provider returned invalid token usage');
  const inputTokens = run.budget.usage.inputTokens + usage.inputTokens;
  const outputTokens = run.budget.usage.outputTokens + usage.outputTokens;
  const providerTokens = run.budget.usage.providerTokens + usage.totalTokens;
  if (![inputTokens, outputTokens, providerTokens].every(Number.isSafeInteger)) {
    throw transitionError(run, 'provider-token usage overflowed its durable counter');
  }
  run.budget.usage.inputTokens = inputTokens;
  run.budget.usage.outputTokens = outputTokens;
  run.budget.usage.providerTokens = providerTokens;
  const pricing = run.budget.limits.pricing;
  if (pricing) {
    const moneyMicrosUsd = run.budget.usage.moneyMicrosUsd + (
      usage.inputTokens * pricing.inputUsdPerMillionTokens
      + usage.outputTokens * pricing.outputUsdPerMillionTokens
    );
    if (!Number.isFinite(moneyMicrosUsd)) {
      throw transitionError(run, 'money usage overflowed its durable counter');
    }
    run.budget.usage.moneyMicrosUsd = moneyMicrosUsd;
  }
}

function assertBudgetAvailable(run: DurableRun): void {
  const exhausted = exhaustedRunBudget(run);
  if (exhausted) throw new RunBudgetExceededError(exhausted.code, exhausted.summary);
}

function parseRun(value: unknown): DurableRun {
  if (typeof value !== 'string') throw new RunCheckpointError('Run state row is missing JSON.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new RunCheckpointError('Run state row contains invalid JSON.');
  }
  if (
    !parsed
    || typeof parsed !== 'object'
    || !('schemaVersion' in parsed)
    || parsed.schemaVersion !== 1
    || !('id' in parsed)
    || typeof parsed.id !== 'string'
    || !('sessionId' in parsed)
    || typeof parsed.sessionId !== 'string'
    || (
      (!('lifecycle' in parsed) || typeof parsed.lifecycle !== 'string')
      && (!('status' in parsed) || typeof parsed.status !== 'string')
    )
    || !('phase' in parsed)
    || typeof parsed.phase !== 'string'
    || !('rounds' in parsed)
    || !Array.isArray(parsed.rounds)
  ) throw new RunCheckpointError('Run state row has an unsupported shape.');
  const legacyStatus = 'status' in parsed && typeof parsed.status === 'string'
    ? parsed.status
    : undefined;
  const hasExplicitLifecycle = 'lifecycle' in parsed;
  const run = parsed as unknown as DurableRun;
  // Phase 1 schema-1 rows predate explicit Action State. The additive field is
  // normalized here so old active runs remain resumable without a migration.
  if (!run.actions || typeof run.actions !== 'object' || Array.isArray(run.actions)) {
    run.actions = {};
  }
  if (!run.progress || typeof run.progress !== 'object' || Array.isArray(run.progress)) {
    run.progress = emptyDurableProgress();
  }
  if (!run.budget || typeof run.budget !== 'object' || Array.isArray(run.budget)) {
    run.budget = {
      limits: { activeTimeMs: 10 * 60 * 1000, providerTokens: 320_000 },
      usage: emptyBudgetUsage(),
    };
    for (const checkpoint of run.rounds) {
      applyBudgetCharge(run, { providerUsage: checkpoint.response.usage ?? null });
    }
  }
  // Schema-1 Actions created before intentDigest derive the same non-sensitive
  // binding on read, so active Runs remain resumable without rewriting history.
  for (const action of Object.values(run.actions)) {
    if (typeof action.intentDigest === 'string' && action.intentDigest.length > 0) continue;
    action.intentDigest = durableIntentDigest({
      verb: action.verb,
      pageDigest: action.pageDigest,
      ...(action.target ? { target: action.target } : {}),
      effect: action.reconciliation,
    });
  }
  const persistedTerminal = run.pendingTerminal as unknown as {
    resolution?: DurableRunResolution;
    stopReason?: string;
    summary?: string;
  } | undefined;
  if (persistedTerminal?.stopReason && !persistedTerminal.resolution) {
    run.pendingTerminal = {
      resolution: legacyRunResolution(
        legacyStatus,
        persistedTerminal.stopReason,
        persistedTerminal.summary,
        run,
      ),
    };
  }
  if (run.lifecycle !== 'active' && run.lifecycle !== 'terminal') {
    run.lifecycle = legacyStatus === 'active' ? 'active' : 'terminal';
  }
  if (run.lifecycle === 'terminal' && !run.resolution) {
    run.resolution = run.pendingTerminal?.resolution
      ?? legacyRunResolution(legacyStatus, undefined, undefined, run);
  }
  if (run.lifecycle === 'active' && run.resolution) {
    if (hasExplicitLifecycle) {
      throw new RunCheckpointError(`Run ${run.id} is active but already has a terminal resolution.`);
    }
    delete run.resolution;
  }
  if (run.completion && !Array.isArray(run.completion.evidenceIds)) {
    run.completion.evidenceIds = [];
  }
  delete (run as unknown as { status?: string }).status;
  const evidenceIds = new Set<string>();
  for (const checkpoint of run.rounds) {
    if (!checkpoint.plan) continue;
    let problem: string | undefined;
    try {
      problem = durableActionPlanProblem(checkpoint.response, checkpoint.plan);
    } catch {
      problem = 'the normalized plan has an unsupported shape';
    }
    if (problem) {
      throw new RunCheckpointError(
        `Run ${run.id} round ${checkpoint.round} has an invalid normalized plan: ${problem}.`,
      );
    }
    for (const [callId, result] of Object.entries(checkpoint.toolResults)) {
      if (!result.taskEvidence) continue;
      const evidenceProblem = durableTaskEvidenceProblem(run, checkpoint, callId, result);
      if (evidenceProblem) {
        throw new RunCheckpointError(
          `Run ${run.id} round ${checkpoint.round} has invalid task evidence: ${evidenceProblem}.`,
        );
      }
      if (evidenceIds.has(result.taskEvidence.id)) {
        throw new RunCheckpointError(`Run ${run.id} repeats task evidence ${result.taskEvidence.id}.`);
      }
      evidenceIds.add(result.taskEvidence.id);
    }
  }
  const stateProblem = durableRunStateProblem(run);
  if (stateProblem) {
    throw new RunCheckpointError(`Run ${run.id} has an invalid resolution state: ${stateProblem}.`);
  }
  return run;
}

function cloneRun(run: DurableRun): DurableRun {
  return JSON.parse(JSON.stringify(run)) as DurableRun;
}

function cloneResolution(resolution: DurableRunResolution): DurableRunResolution {
  return JSON.parse(JSON.stringify(resolution)) as DurableRunResolution;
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

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function isFactDigest(value: string): boolean {
  return /^[a-f0-9]{64}$/.test(value);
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
    !isFactDigest(evidence.urlDigest)
    || !isFactDigest(evidence.structureDigest)
    || !normalizeProgressFact(result.content)
  ) return 'the evidence has no valid external observation digest';

  if (evidence.kind === 'browser_observation') {
    if (
      action
      || result.action
      || planned.invocation.kind !== 'browser'
      || !isTaskEvidenceBrowserCommand(evidence.command)
      || !sameStrings(evidence.command, planned.invocation.command)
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

function durableTaskEvidenceProblem(
  run: DurableRun,
  checkpoint: DurableModelRound,
  callId: string,
  result: DurableToolResult,
): string | undefined {
  const evidence = result.taskEvidence;
  if (!evidence) return undefined;
  const expectedId = durableTaskEvidenceId(run.id, checkpoint.round, callId);
  const marker = `\n\n${taskEvidenceMarker(expectedId)}`;
  if (
    result.synthetic
    || evidence.id !== expectedId
    || evidence.round !== checkpoint.round
    || evidence.toolCallId !== callId
    || typeof evidence.observedAt !== 'string'
    || !isFactDigest(evidence.observationDigest)
    || !isFactDigest(evidence.urlDigest)
    || !isFactDigest(evidence.structureDigest)
    || !result.content.endsWith(marker)
  ) return `evidence ${evidence.id} has an invalid durable binding`;

  const observation = result.content.slice(0, -marker.length);
  if (durableFactDigest(normalizeProgressFact(observation)) !== evidence.observationDigest) {
    return `evidence ${evidence.id} no longer matches its tool result`;
  }
  const planned = checkpoint.plan?.kind === 'actions'
    ? checkpoint.plan.actions.find((candidate) => candidate.callId === callId)
    : undefined;
  if (!planned) return `evidence ${evidence.id} has no normalized action`;

  if (evidence.kind === 'browser_observation') {
    if (
      planned.invocation.kind !== 'browser'
      || !evidence.command
      || evidence.actionId
      || !isTaskEvidenceBrowserCommand(evidence.command)
      || !sameStrings(evidence.command, planned.invocation.command)
    ) return `evidence ${evidence.id} has an invalid browser-read contract`;
    return undefined;
  }

  const action = evidence.actionId ? run.actions[evidence.actionId] : undefined;
  if (
    evidence.command
    || !action
    || action.id !== durableActionId(run.id, checkpoint.round, callId)
    || action.status !== 'verified'
    || action.auditRecorded !== true
  ) return `evidence ${evidence.id} has no verified audited Action`;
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
    || !sameStrings(permit.evidenceIds, candidate.evidenceIds)
    || !sameStrings(permit.actionIds, actionIds)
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
    !isFactDigest(witness.urlDigest)
    || !isFactDigest(witness.structureDigest)
    || completionWitnessDigest(witness) !== permit.witnessDigest
    || !sameStrings(witness.evidenceIds, candidate.evidenceIds)
    || !sameStrings(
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
    if (!sameStrings(supplied, pendingActionIds)) {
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
  return cloneResolution(resolution);
}

function durableRunStateProblem(run: DurableRun): string | undefined {
  const budgetProblem = durableRunBudgetProblem(run);
  if (budgetProblem) return `budget ${budgetProblem}`;
  const completionProblem = durableCompletionStateProblem(run);
  if (completionProblem) return `completion ${completionProblem}`;
  const pendingProblem = run.pendingTerminal
    ? durableResolutionProblem(run.pendingTerminal.resolution)
    : undefined;
  if (pendingProblem) return `pending terminal ${pendingProblem}`;
  const terminalProblem = run.resolution
    ? durableResolutionProblem(run.resolution)
    : undefined;
  if (terminalProblem) return `terminal ${terminalProblem}`;

  if (run.lifecycle === 'active') {
    if (run.resolution) return 'an active Run cannot carry a terminal resolution';
    if (run.pendingTerminal && run.phase !== 'projecting_session') {
      return 'a pending terminal resolution requires the projecting_session phase';
    }
  } else {
    if (!run.resolution) return 'a terminal Run requires exactly one resolution';
    if (run.wait) return 'a terminal Run cannot remain suspended';
    if (
      run.pendingTerminal
      && JSON.stringify(run.pendingTerminal.resolution) !== JSON.stringify(run.resolution)
    ) {
      return 'the terminal resolution differs from its pending projection fact';
    }
  }

  const resolution = run.resolution ?? run.pendingTerminal?.resolution;
  if (!resolution) return undefined;
  const pendingActionIds = pendingSideEffectActionIds(run);
  if (resolution.kind !== 'outcome_unknown') {
    return pendingActionIds.length > 0
      ? `${resolution.kind} hides pending side-effect Actions ${pendingActionIds.join(', ')}`
      : undefined;
  }

  const knownActionIds = knownSideEffectActionIds(run);
  const unknownIds = new Set(resolution.actionIds);
  const unknownAction = resolution.actionIds.find((id) => !knownActionIds.has(id));
  if (unknownAction) return `OUTCOME_UNKNOWN references an Action outside this Run: ${unknownAction}`;
  const uncoveredAction = pendingActionIds.find((id) => !unknownIds.has(id));
  return uncoveredAction
    ? `OUTCOME_UNKNOWN omits pending side-effect Action ${uncoveredAction}`
    : undefined;
}

function durableRunBudgetProblem(run: DurableRun): string | undefined {
  const budget = run.budget;
  if (!budget || typeof budget !== 'object') return 'is missing';
  const { limits, usage } = budget;
  if (
    !Number.isSafeInteger(limits.activeTimeMs)
    || limits.activeTimeMs <= 0
    || !Number.isSafeInteger(limits.providerTokens)
    || limits.providerTokens <= 0
  ) return 'limits must be positive integers';
  if ((limits.moneyMicrosUsd === undefined) !== (limits.pricing === undefined)) {
    return 'money limit and explicit pricing must be configured together';
  }
  if (
    limits.moneyMicrosUsd !== undefined
    && (!Number.isFinite(limits.moneyMicrosUsd) || limits.moneyMicrosUsd <= 0)
  ) return 'money limit must be positive';
  if (
    limits.pricing
    && (
      !Number.isFinite(limits.pricing.inputUsdPerMillionTokens)
      || limits.pricing.inputUsdPerMillionTokens < 0
      || !Number.isFinite(limits.pricing.outputUsdPerMillionTokens)
      || limits.pricing.outputUsdPerMillionTokens < 0
    )
  ) return 'pricing must be explicit non-negative numbers';
  for (const [name, value] of Object.entries(usage)) {
    if (!Number.isFinite(value) || value < 0) return `usage ${name} must be non-negative`;
    if (name !== 'moneyMicrosUsd' && !Number.isSafeInteger(value)) {
      return `usage ${name} must be an integer`;
    }
  }
  return undefined;
}

function durableCompletionStateProblem(run: DurableRun): string | undefined {
  const candidate = run.completion;
  if (!candidate || (candidate.source !== 'complete_task' && candidate.source !== 'report_blocked')) {
    return undefined;
  }
  if (
    candidate.id !== durableCompletionId(run.id, candidate.round, candidate.toolCallId)
    || !candidate.toolCallId
    || !candidate.summary.trim()
    || !sameStrings(candidate.evidenceIds, [...new Set(candidate.evidenceIds)].sort())
    || (candidate.source === 'complete_task') !== (candidate.outcome === 'done')
    || (candidate.source === 'report_blocked') !== (candidate.outcome === 'blocked')
    || (candidate.outcome === 'done' && candidate.evidenceIds.length === 0)
    || (candidate.outcome === 'blocked' && candidate.evidenceIds.length > 0)
  ) return 'candidate does not match the explicit control protocol';

  if (candidate.status === 'checking') {
    return candidate.witness || candidate.permit
      ? 'a checking candidate already carries Gate authority'
      : undefined;
  }
  if (candidate.status === 'rejected') {
    return candidate.witness || candidate.permit || !candidate.reason?.trim()
      ? 'a rejected candidate carries authority or lacks a reason'
      : undefined;
  }
  if (candidate.status !== 'verified' || !candidate.permit) {
    return 'candidate has an unsupported resolution state';
  }

  const permit = candidate.permit;
  const actionIds = Object.values(run.actions)
    .sort((left, right) => left.round - right.round || left.id.localeCompare(right.id))
    .map((action) => action.id);
  const binding = {
    runId: permit.runId,
    generation: permit.generation,
    candidateId: permit.candidateId,
    outcome: permit.outcome,
    evidenceIds: [...permit.evidenceIds],
    actionIds: [...permit.actionIds],
    ...(permit.witnessDigest ? { witnessDigest: permit.witnessDigest } : {}),
  };
  if (
    permit.runId !== run.id
    || permit.candidateId !== candidate.id
    || permit.outcome !== candidate.outcome
    || !sameStrings(permit.evidenceIds, candidate.evidenceIds)
    || !sameStrings(permit.actionIds, actionIds)
    || completionPermitDigest(binding) !== permit.digest
  ) return 'permit no longer matches its durable candidate';

  if (candidate.outcome === 'blocked') {
    return candidate.witness || permit.witnessDigest
      ? 'a blocked candidate carries a success witness'
      : undefined;
  }
  const witness = candidate.witness;
  if (
    !witness
    || witness.generation !== permit.generation
    || !isFactDigest(witness.urlDigest)
    || !isFactDigest(witness.structureDigest)
    || !sameStrings(witness.evidenceIds, candidate.evidenceIds)
    || !sameStrings(
      witness.actionIds,
      completionEffectFrontier(run).map((action) => action.id),
    )
    || !permit.witnessDigest
    || completionWitnessDigest({
      urlDigest: witness.urlDigest,
      structureDigest: witness.structureDigest,
      actionIds: [...witness.actionIds],
      evidenceIds: [...witness.evidenceIds],
    }) !== permit.witnessDigest
  ) return 'success witness no longer matches its permit';
  return undefined;
}

function durableResolutionProblem(resolution: unknown): string | undefined {
  if (!resolution || typeof resolution !== 'object' || !('kind' in resolution)) {
    return 'has an unsupported shape';
  }
  const candidate = resolution as Record<string, unknown>;
  if (
    candidate.kind !== 'succeeded'
    && (typeof candidate.summary !== 'string' || candidate.summary.trim().length === 0)
  ) return 'requires a non-empty summary';

  switch (candidate.kind) {
    case 'responded':
      return undefined;
    case 'succeeded':
      return candidate.summary === undefined || typeof candidate.summary === 'string'
        ? undefined
        : 'has a non-string success summary';
    case 'blocked':
      return isBlockedCode(candidate.code) ? undefined : 'has an unsupported blocked code';
    case 'failed':
      return isFailureCode(candidate.code) ? undefined : 'has an unsupported failure code';
    case 'cancelled':
      return candidate.code === 'user_cancelled' ? undefined : 'has an unsupported cancellation code';
    case 'outcome_unknown': {
      if (candidate.code !== 'unreconciled_side_effect') {
        return 'has an unsupported unknown-outcome code';
      }
      if (!Array.isArray(candidate.actionIds) || candidate.actionIds.length === 0) {
        return 'requires at least one Action ID';
      }
      if (candidate.actionIds.some((id) => typeof id !== 'string' || id.trim() !== id || !id)) {
        return 'contains an invalid Action ID';
      }
      const normalized = [...new Set(candidate.actionIds)].sort();
      return sameStrings(candidate.actionIds, normalized)
        ? undefined
        : 'Action IDs must be unique and sorted';
    }
    default:
      return 'has an unsupported resolution kind';
  }
}

function knownSideEffectActionIds(run: DurableRun): Set<string> {
  const ids = new Set(Object.keys(run.actions));
  for (const checkpoint of run.rounds) {
    if (checkpoint.plan?.kind !== 'actions') continue;
    for (const planned of checkpoint.plan.actions) {
      if (planned.contract.risk === 'gated_write') {
        ids.add(durableActionId(run.id, checkpoint.round, planned.callId));
      }
    }
  }
  return ids;
}

function isBlockedCode(value: unknown): boolean {
  return value === 'model_reported_external_blocker'
    || value === 'template_unavailable'
    || value === 'run_unavailable'
    || value === 'incompatible_recovery'
    || value === 'recovery_policy';
}

function isFailureCode(value: unknown): boolean {
  return value === 'max_rounds'
    || value === 'context_budget'
    || value === 'active_time_budget'
    || value === 'provider_token_budget'
    || value === 'provider_usage_unavailable'
    || value === 'money_budget'
    || value === 'browser_command_interrupted'
    || value === 'no_progress'
    || value === 'livelock'
    || value === 'internal_error';
}

function legacyRunResolution(
  legacyStatus: string | undefined,
  stopReason: string | undefined,
  summary: string | undefined,
  run: DurableRun,
): DurableRunResolution {
  const actionIds = pendingSideEffectActionIds(run);
  if (actionIds.length > 0) {
    return {
      kind: 'outcome_unknown',
      code: 'unreconciled_side_effect',
      summary: summary?.trim() || 'A legacy run contains a side effect that has not been reconciled.',
      actionIds: actionIds as [string, ...string[]],
    };
  }
  if (stopReason === 'done' || legacyStatus === 'completed') {
    return { kind: 'succeeded', ...(summary ? { summary } : {}) };
  }
  if (stopReason === 'blocked' || legacyStatus === 'blocked') {
    return {
      kind: 'blocked',
      code: 'model_reported_external_blocker',
      summary: summary?.trim() || 'The legacy run recorded an external blocker.',
    };
  }
  if (stopReason === 'aborted' || legacyStatus === 'aborted') {
    return {
      kind: 'cancelled',
      code: 'user_cancelled',
      summary: summary?.trim() || 'The legacy run was cancelled before an unresolved side effect existed.',
    };
  }
  return {
    kind: 'failed',
    code: stopReason === 'max_rounds' ? 'max_rounds' : 'internal_error',
    summary: summary?.trim() || 'The legacy run ended because the Kernel could not continue.',
  };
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
