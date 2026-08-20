import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { LlmResponse, ProviderUsage } from '../../runtime/llm/types.js';
import type { DurableEffectContract } from '../durable/effectContract.js';
import type { DurableActionPlan } from '../durable/actionPlan.js';
import type { EvidencePack } from '../memory/retrieval/evidencePack.js';
import type {
  ActionAuthorizationPlan,
  DurableActionAuthorization,
} from '../approval/contract.js';
import type {
  CompletionWitnessInput,
  DurableCompletionPermit,
  DurableCompletionState,
  DurableCompletionWitness,
  DurableTaskEvidence,
  TaskEvidenceInput,
} from '../durable/completionState.js';
import type { CompletionPermit } from '../durable/completionGate.js';
import type { DurableProgressState } from '../durable/progressState.js';
import type {
  DurableFailureCode,
  DurableRunResolution,
  KernelTerminalResolution,
} from '../durable/runResolution.js';

export type {
  CompletionWitnessInput,
  DurableCompletionPermit,
  DurableCompletionState,
  DurableCompletionWitness,
  DurableTaskEvidence,
  TaskEvidenceInput,
} from '../durable/completionState.js';
export type {
  DurableProgressRound,
  DurableProgressState,
} from '../durable/progressState.js';
export type {
  DurableBlockedCode,
  DurableFailureCode,
  DurableRunResolution,
  KernelTerminalResolution,
} from '../durable/runResolution.js';

export { durableFactDigest } from '../durable/effectContract.js';

/**
 * Session 与对话历史持久化实现之间的异步边界。
 *
 * 该边界只保存模型消息，用于上下文恢复；写操作的法证记录由 `OperationLog` 独立负责。
 * `load`/`append` 操作当前活跃会话，`create` 或成功的 `loadById` 会切换该所有权。
 */
export interface SessionStore {
  /** 当前活跃路径是否包含非空会话数据。 */
  exists(): Promise<boolean>;

  /**
   * 加载当前活跃会话的可恢复历史。
   * 实现必须容忍缺失和损坏数据，并以 `null` 表示没有可恢复的完整用户回合。
   */
  load(): Promise<ChatCompletionMessageParam[] | null>;

  /**
   * 以 append-only 方式写入当前活跃会话的一段消息。
   * 调用方按回合停止边界提交；实现不得重排或改写既有历史。
   */
  append(messages: ChatCompletionMessageParam[]): Promise<void>;

  /**
   * 将一个 terminal Run 的完整消息作为单个幂等投影写入指定 Session。
   * 同一 run id 的重复物理记录在读取时只展开一次。
   */
  appendRun(
    sessionId: string,
    runId: string,
    messages: ChatCompletionMessageParam[],
  ): Promise<void>;

  /** 归档当前活跃会话并清除活跃指向；没有可归档内容时允许无操作返回。 */
  archive(): Promise<void>;

  /**
   * 从会话事实源派生元信息并按最近活动时间倒序返回。
   * 单个条目不可访问时不得中断整个列表；消息正文不应出现在元信息中。
   */
  list(): Promise<SessionMeta[]>;

  /**
   * 按 id 加载并切换当前活跃会话。
   * 找不到或无法恢复时返回 `null`，并保持原活跃会话不变。
   * `excludeRunId` 表示正在恢复独立 Run；此时尚未产生 Session 文件也应绑定 id 并返回空历史。
   */
  loadById(
    id: string,
    excludeRunId?: string,
  ): Promise<ChatCompletionMessageParam[] | null>;

  /**
   * 创建并切换到新会话。名字可省略，由实现从后续 terminal Run 投影确定性派生。
   */
  create(name?: string): Promise<SessionHandle>;
}

/** 可安全展示的会话索引信息，不包含消息正文。 */
export interface SessionMeta {
  /** 与存储文件绑定的稳定标识；排序语义不编码在 id 中。 */
  id: string;
  /** 用户指定或从首条用户指令确定性派生的展示名。 */
  name: string;
  /** 从可恢复历史派生的用户回合数。 */
  turnCount: number;
  /** 存储实现认定的最后活动时间，供展示和排序。 */
  lastActiveAt: string;
}

/** 新会话的稳定句柄。 */
export interface SessionHandle {
  id: string;
}

/** Run 的持久生命周期；任务结果由正交的 `resolution` 判别联合表示。 */
export type DurableRunLifecycle = 'active' | 'terminal';

/** active Run 的唯一下一步位置。 */
export type DurableRunPhase =
  | 'ready_for_model'
  | 'model_in_flight'
  | 'dispatching_tools'
  | 'projecting_session';

/**
 * 一轮模型披露的动态 Capability 绑定。
 *
 * @property toolName - 模型看见的私有工具名。
 * @property capabilityId - 受信任 artifact 的稳定 ID。
 * @property fingerprint - 模型决策时 artifact 的内容指纹。
 * @property effect - 恢复时可否自动重试的声明效果。
 */
export type RunCapabilityBinding = {
  toolName: string;
  capabilityId: string;
  fingerprint: string;
  effect: 'read' | 'composite-write';
};

/**
 * 已 durable commit 的单个工具结果。
 *
 * @property content - 回填模型协议的精确文本。
 * @property completedAt - 本地事务提交时间。
 * @property evidencePack - evidence 工具恢复注入所需的结构化内容。
 * @property taskEvidence - Completion Gate 可引用并重放的外部任务事实。
 * @property synthetic - 是否由恢复策略产生而未调用外部工具。
 * @property completion - Completion Gate 原子决议时写入的控制结果。
 * @property stop - 升级前 finish checkpoint 的只读兼容字段；新工具结果输入无法构造。
 */
export type DurableToolResult = {
  content: string;
  completedAt: string;
  evidencePack?: EvidencePack;
  taskEvidence?: DurableTaskEvidence;
  synthetic?: boolean;
  completion?: { outcome: 'done' | 'blocked'; summary: string };
  stop?: { outcome: 'done' | 'blocked'; summary: string };
};

/**
 * 一次完整模型结果及其工具 checkpoint。
 *
 * @property round - 与 Kernel 诊断一致的 1-based 模型轮次。
 * @property response - 已完整收流的原始模型协议结果。
 * @property toolsetDigest - 该模型请求实际工具 schema 的摘要。
 * @property capabilityBindings - 动态工具在该轮绑定的 artifact 身份。
 * @property plan - 与原始响应原子提交、供分发与恢复唯一消费的规范化计划；缺失仅表示旧 Run。
 * @property toolResults - 按 call id 索引的已提交结果。
 */
export type DurableModelRound = {
  round: number;
  response: LlmResponse;
  toolsetDigest: string;
  capabilityBindings: RunCapabilityBinding[];
  plan?: DurableActionPlan;
  toolResults: Record<string, DurableToolResult>;
};

/**
 * 可跨模型轮次恢复的最小轨迹。
 *
 * @property steps - 已执行的语义步骤。
 * @property writes - 已观察到的实际写入数。
 * @property snapshotBeforeLastWrite - route 学习所需的最近写前页面结构。
 * @property urlBeforeLastWrite - 最近写前页面 URL。
 * @property knowledgeUsed - 已用于本 Run 的知识名称。
 */
export type DurableTrajectory = {
  steps: string[];
  writes: number;
  snapshotBeforeLastWrite?: string;
  urlBeforeLastWrite?: string;
  knowledgeUsed: string[];
};

/** Run 创建时冻结的资源上限与可选显式价格。 */
export type DurableRunBudgetLimits = {
  activeTimeMs: number;
  providerTokens: number;
  moneyMicrosUsd?: number;
  pricing?: {
    inputUsdPerMillionTokens: number;
    outputUsdPerMillionTokens: number;
  };
};

/** 只由已提交 checkpoint 累加的资源账本。 */
export type DurableRunBudget = {
  limits: DurableRunBudgetLimits;
  usage: {
    activeTimeMs: number;
    inputTokens: number;
    outputTokens: number;
    providerTokens: number;
    moneyMicrosUsd: number;
    unmeteredModelCalls: number;
  };
};

/** 单个 checkpoint 原子记入 Run 的新增消耗。 */
export type RunBudgetCharge = {
  activeTimeMs?: number;
  providerUsage?: ProviderUsage | null;
};

/** Durable Action 在 dispatch、恢复和终态对账之间的显式生命周期。 */
export type DurableActionStatus =
  | 'intent_committed'
  | 'awaiting_approval'
  | 'authorized'
  | 'dispatching'
  | 'unknown'
  | 'verified'
  | 'failed'
  | 'cancelled'
  | 'recovery_required';

/** 写入进入 dispatch 后失去同步结果的稳定原因。 */
export type DurableActionInterruptionReason =
  | 'timeout'
  | 'cancelled'
  | 'process_exit'
  | 'process_crash';

/**
 * 不依赖浏览器 ref 的目标身份。
 *
 * @property role - accessibility role。
 * @property name - accessible name；空串表示页面没有提供名字。
 * @property column - 表格目标签发时绑定的列；缺失表示没有列级保证。
 */
export type DurableTargetIdentity = {
  role: string;
  name: string;
  column?: string;
};

/**
 * 重启后允许 deterministic reconciliation 的效果契约。
 *
 * @remarks
 * 只保存规范化值的摘要，不保存可能敏感的明文；不支持的写入保持显式 unsupported。
 */
export type DurableReconciliationContract = DurableEffectContract;

/**
 * 单个浏览器写操作的 durable authority。
 *
 * @property id - 由 run、round 和 tool call 共同决定的稳定 action ID。
 * @property round - 产生该 action 的模型轮次。
 * @property toolCallId - 所属工具调用 ID。
 * @property verb - 写入动词，仅用于恢复分类和审计关联。
 * @property purpose - 不含浏览器 ref 的人类可读意图。
 * @property status - 当前 action 生命周期状态。
 * @property pageDigest - intent commit 时页面 URL 的摘要。
 * @property target - 模型选择目标时的语义身份；缺失时不得自动对账。
 * @property reconciliation - 可执行的恢复对账契约。
 * @property intentDigest - 绑定动词、页面、目标和效果契约的稳定摘要。
 * @property duplicateOf - 同一 Run 内已终态的相同语义写；存在时本 Action 不得授权或 dispatch。
 * @property interruption - Action 进入 UNKNOWN 时的非敏感中断事实。
 * @property effectInvalidation - 恢复时实时页面已回到 expected-before 的事实；存在时同一
 *   语义写可重新规划，但历史执行与审计结论保持不变。
 * @property auditRecorded - terminal action 是否已有唯一审计记录。
 * @property resolutionSummary - 状态收敛时的非敏感说明。
 * @property preparedAt - intent commit 时间。
 * @property updatedAt - 最近状态转换时间。
 */
export type DurableAction = {
  id: string;
  round: number;
  toolCallId: string;
  verb: string;
  purpose: string;
  status: DurableActionStatus;
  pageDigest: string;
  target?: DurableTargetIdentity;
  reconciliation: DurableReconciliationContract;
  intentDigest: string;
  duplicateOf?: string;
  interruption?: {
    reason: DurableActionInterruptionReason;
    detectedAt: string;
  };
  effectInvalidation?: {
    detectedAt: string;
    summary: string;
  };
  authorization?: DurableActionAuthorization;
  auditRecorded?: boolean;
  resolutionSummary?: string;
  preparedAt: string;
  updatedAt: string;
};

/**
 * 等待 human approval 的 durable suspension。
 *
 * @property kind - 与普通用户输入隔离的审批判别字段。
 * @property actionId - 唯一被阻塞的 Durable Action。
 * @property requestId - 与 Action authorization 交叉校验的稳定审批请求 ID。
 * @property since - 审批等待提交的时间。
 */
export type DurableApprovalWait = {
  kind: 'approval';
  actionId: string;
  requestId: string;
  since: string;
};

/**
 * 等待用户补充非敏感事实或选择的 durable suspension。
 *
 * @property kind - 与 approval、recovery 隔离的输入判别字段。
 * @property requestId - 由 Run、round 和 tool call 决定的稳定请求 ID。
 * @property round - 产生问题的模型轮次。
 * @property toolCallId - 等待回答的 `request_input` 调用。
 * @property question - 恢复后必须原样展示的具体问题。
 * @property context - 可选的非敏感问题背景。
 * @property since - 问题与模型 checkpoint 原子提交的时间。
 *
 * @remarks
 * 回答作为该 tool call 的结果提交；提交前不得推进模型或工具执行。
 */
export type DurableUserInputWait = {
  kind: 'user_input';
  requestId: string;
  round: number;
  toolCallId: string;
  question: string;
  context?: string;
  since: string;
};

/**
 * Active Run 暂停推进时等待的单一外部事实。
 *
 * @remarks
 * phase 仍表示执行游标；wait 是正交 suspension。判别联合使 approval 与普通输入
 * 无法消费彼此的决定，一个 Run 同时最多存在一个 wait。
 */
export type DurableRunWait = DurableApprovalWait | DurableUserInputWait;

/** terminal 事实先于 Session 投影提交，投影成功后才关闭 Run。 */
export type PendingRunTerminal = {
  resolution: DurableRunResolution;
};

/**
 * RunStore 的完整可恢复快照。
 *
 * @property id - 单个 `Kernel.runTurn` 的稳定 ID。
 * @property sessionId - 完成后接收消息投影的 Session。
 * @property instruction - 创建 Run 时已经 durable commit 的用户输入。
 * @property templateContext - 模板调用的原始输入 envelope。
 * @property lifecycle - 与任务结果正交的 active/terminal 生命周期。
 * @property resolution - terminal 后唯一、不可改写的任务结果。
 * @property phase - active Run 的执行游标。
 * @property round - 当前或下一次 1-based 模型轮次。
 * @property maxRounds - Run 创建时冻结的轮次上限。
 * @property generation - 恢复 claim 的 fencing token。
 * @property modelId - Run 创建时的模型身份，仅用于兼容性诊断。
 * @property modelAttempts - 每轮发起过的 provider attempt 数。
 * @property toolAttempts - 每个逻辑工具 step 发起过的 attempt 数。
 * @property rounds - durable model/tool checkpoint 序列。
 * @property actions - 按稳定 action ID 索引的浏览器写生命周期。
 * @property trajectory - route 和归因所需的最小执行轨迹。
 * @property progress - 仅由外部事实摘要组成的 bounded durable 进展账本。
 * @property budget - 创建时冻结的限额与逐 checkpoint 累加的实际消耗。
 * @property recoveryObservation - 最近一次恢复时重新读取的实时页面。
 * @property completion - 正在检查或已经决议的任务终止候选。
 * @property pendingTerminal - 等待幂等 Session 投影的 terminal 事实。
 * @property lastEventSeq - 已提交控制事件的单调序号。
 * @property createdAt - Run 创建时间。
 * @property updatedAt - 最近 checkpoint 时间。
 */
export type DurableRun = {
  schemaVersion: 1;
  id: string;
  sessionId: string;
  instruction: string;
  templateContext?: { name: string; data: string };
  lifecycle: DurableRunLifecycle;
  resolution?: DurableRunResolution;
  phase: DurableRunPhase;
  round: number;
  maxRounds: number;
  generation: number;
  modelId: string;
  modelAttempts: Record<string, number>;
  toolAttempts: Record<string, number>;
  rounds: DurableModelRound[];
  actions: Record<string, DurableAction>;
  wait?: DurableRunWait;
  trajectory: DurableTrajectory;
  progress: DurableProgressState;
  budget: DurableRunBudget;
  recoveryObservation?: { url: string; snapshot: string };
  completion?: DurableCompletionState;
  pendingTerminal?: PendingRunTerminal;
  lastEventSeq: number;
  createdAt: string;
  updatedAt: string;
};

/** `/resume` 列表所需的非敏感 active Run 摘要。 */
export type DurableRunMeta = Pick<
  DurableRun,
  'id' | 'sessionId' | 'instruction' | 'phase' | 'round' | 'wait' | 'updatedAt'
>;

/** Run 发生进程级恢复后使用的稳定写入凭据。 */
export type RunClaim = { runId: string; generation: number };

declare const fencedRunClaimBrand: unique symbol;

/**
 * 已在 RunStore 内重新确认所有权、且 generation 暂时不能前进的 claim。
 *
 * @remarks 只能由 {@link RunStore.withClaimFence} 的回调获得；需要跨存储副作用的代码
 * 接受该类型而不是普通 {@link RunClaim}，避免先检查 generation、后写外部存储的竞态。
 */
export type FencedRunClaim = RunClaim & {
  readonly [fencedRunClaimBrand]: true;
};

/** 新 Run 的冻结输入。 */
export type CreateRunInput = {
  sessionId: string;
  instruction: string;
  templateContext?: { name: string; data: string };
  maxRounds: number;
  modelId: string;
  budget: DurableRunBudgetLimits;
};

/**
 * 恢复观察与已验证页面效果失效在一个 checkpoint 中提交的输入。
 *
 * @property url - 恢复时实时页面 URL。
 * @property snapshot - 不含旧 ref 的实时页面结构及恢复提示。
 * @property effectInvalidations - 已由只读 expected-before 对账证明不再存在的 Action 效果。
 *
 * @remarks
 * 失效不改写历史执行状态或审计；它只撤销重复动作抑制，使当前页面可重新建立同一效果。
 */
export type RecoveryObservationInput = {
  url: string;
  snapshot: string;
  effectInvalidations?: Array<{ actionId: string; summary: string }>;
};

/**
 * dispatch 前提交的非敏感写意图。
 *
 * @property round - 所属模型轮次。
 * @property toolCallId - 所属工具调用 ID。
 * @property verb - 写入动词。
 * @property purpose - 人类可读意图。
 * @property pageDigest - 当前页面 URL 的摘要。
 * @property target - 不含 ref 的目标身份。
 * @property reconciliation - 重启后允许执行的 deterministic check。
 */
export type PrepareActionInput = {
  round: number;
  toolCallId: string;
  verb: string;
  purpose: string;
  pageDigest: string;
  target?: DurableTargetIdentity;
  reconciliation: DurableReconciliationContract;
  authorization: ActionAuthorizationPlan;
};

/**
 * 工具结果与 action 状态在同一事务中收敛所需的信息。
 *
 * @property actionId - 被收敛的稳定 action ID。
 * @property status - 允许写入工具结果后的 action 终态。
 * @property auditRecorded - 是否存在与 action ID 绑定的唯一 durable audit。
 * @property summary - 不含敏感值的收敛说明。
 */
export type CommitActionResult = {
  actionId: string;
  status: 'verified' | 'failed' | 'cancelled' | 'recovery_required';
  auditRecorded: boolean;
  summary: string;
};

/** 工具完成事务写入的全部恢复信息。 */
export type CommitToolResultInput = {
  content: string;
  trajectory: DurableTrajectory;
  evidencePack?: EvidencePack;
  taskEvidence?: TaskEvidenceInput;
  synthetic?: boolean;
  action?: CommitActionResult;
  budgetCharge?: RunBudgetCharge;
};

/** human rejection 与 tool result 在一个事务中提交所需的数据。 */
export type RejectActionInput = {
  content: string;
  trajectory: DurableTrajectory;
  summary: string;
};

/**
 * 独立于 Session History 和 OperationLog 的 durable Run 边界。
 *
 * @remarks
 * 所有 mutation 都校验 {@link RunClaim}；checkpoint 失败必须在下一次模型或工具调用前抛出。
 */
export type RunStore = {
  create(input: CreateRunInput): Promise<DurableRun>;
  get(runId: string): Promise<DurableRun | null>;
  listActive(): Promise<DurableRunMeta[]>;
  claim(runId: string): Promise<DurableRun | null>;
  /**
   * 在 claim 仍为当前 owner 且 generation 无法前进期间执行一个短外部投影。
   * 回调不得再次调用 RunStore；失败时不得吞掉 fencing 或持久化错误。
   */
  withClaimFence<T>(
    claim: RunClaim,
    operation: (fencedClaim: FencedRunClaim) => Promise<T>,
  ): Promise<T>;
  recordRecoveryObservation(
    claim: RunClaim,
    observation: RecoveryObservationInput,
  ): Promise<DurableRun>;
  chargeBudget(claim: RunClaim, charge: RunBudgetCharge): Promise<DurableRun>;
  markModelStarted(claim: RunClaim, round: number): Promise<DurableRun>;
  commitModel(
    claim: RunClaim,
    round: number,
    response: LlmResponse,
    toolsetDigest: string,
    capabilityBindings: RunCapabilityBinding[],
    plan: DurableActionPlan,
    budgetCharge: RunBudgetCharge,
  ): Promise<DurableRun>;
  suppressDuplicateReads(claim: RunClaim, round: number): Promise<DurableRun>;
  markToolStarted(
    claim: RunClaim,
    round: number,
    callId: string,
  ): Promise<DurableRun>;
  prepareAction(claim: RunClaim, input: PrepareActionInput): Promise<DurableRun>;
  authorizeAction(
    claim: RunClaim,
    actionId: string,
    requestId: string,
  ): Promise<DurableRun>;
  rejectAction(
    claim: RunClaim,
    actionId: string,
    requestId: string,
    result: RejectActionInput,
  ): Promise<DurableRun>;
  provideUserInput(
    claim: RunClaim,
    requestId: string,
    answer: string,
  ): Promise<DurableRun>;
  resolveCompletion(
    claim: RunClaim,
    candidateId: string,
    decision:
      | { status: 'verified'; permit: CompletionPermit }
      | { status: 'rejected'; reason: string },
  ): Promise<DurableRun>;
  markActionDispatching(claim: RunClaim, actionId: string): Promise<DurableRun>;
  markActionUnknown(
    claim: RunClaim,
    actionId: string,
    reason: DurableActionInterruptionReason,
  ): Promise<DurableRun>;
  commitToolResult(
    claim: RunClaim,
    round: number,
    callId: string,
    result: CommitToolResultInput,
  ): Promise<DurableRun>;
  prepareTerminal(
    claim: RunClaim,
    resolution: KernelTerminalResolution,
    pendingToolContent?: string,
  ): Promise<DurableRun>;
  completeProjection(claim: RunClaim): Promise<DurableRun>;
};

/** checkpoint 不可提交时保留 active Run，调用方不得继续产生新外部动作。 */
export class RunCheckpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunCheckpointError';
  }
}

/** RunStore 在外部调用 checkpoint 前发现冻结预算已经耗尽。 */
export class RunBudgetExceededError extends RunCheckpointError {
  constructor(
    readonly code: DurableFailureCode,
    readonly summary: string,
  ) {
    super(summary);
    this.name = 'RunBudgetExceededError';
  }
}

/** 下一次普通模型/工具调用前必须执行的稳定预算终止判定。 */
export function exhaustedRunBudget(run: DurableRun):
  | { code: DurableFailureCode; summary: string }
  | undefined {
  const { limits, usage } = run.budget;
  if (usage.unmeteredModelCalls > 0) {
    return {
      code: 'provider_usage_unavailable',
      summary: 'The provider omitted token usage, so the hard provider-token budget cannot be enforced.',
    };
  }
  if (usage.activeTimeMs >= limits.activeTimeMs) {
    return {
      code: 'active_time_budget',
      summary: `The run used its ${limits.activeTimeMs} ms active-time budget.`,
    };
  }
  if (usage.providerTokens >= limits.providerTokens) {
    return {
      code: 'provider_token_budget',
      summary: `The run used its ${limits.providerTokens} provider-token budget.`,
    };
  }
  if (
    limits.moneyMicrosUsd !== undefined
    && usage.moneyMicrosUsd >= limits.moneyMicrosUsd
  ) {
    return {
      code: 'money_budget',
      summary: `The run used its $${(limits.moneyMicrosUsd / 1_000_000).toFixed(6)} money budget.`,
    };
  }
  return undefined;
}

/**
 * 为 tool call 生成在指定 Run 中唯一且可重建的 action ID。
 *
 * @param runId - 持久 Run ID。
 * @param round - 1-based 模型轮次。
 * @param toolCallId - provider 返回的 tool call ID。
 * @returns 该逻辑写动作的稳定 ID。
 */
export function durableActionId(runId: string, round: number, toolCallId: string): string {
  return `${runId}:${round}:${toolCallId}`;
}

/**
 * 返回当前 Run 中可能已经产生、但尚未得到确定结论的副作用身份。
 *
 * @remarks
 * Durable Action 是首选事实源。旧的 composite capability 尚无逐动作 checkpoint，
 * 因而只在 gated-write tool attempt 已提交且结果缺失时保守派生同一稳定 Action ID。
 */
export function pendingSideEffectActionIds(run: DurableRun): string[] {
  const ids = new Set(
    Object.values(run.actions)
      .filter((action) => (
        action.status === 'dispatching'
        || action.status === 'unknown'
        || action.status === 'recovery_required'
      ))
      .map((action) => action.id),
  );
  for (const checkpoint of run.rounds) {
    if (checkpoint.plan?.kind !== 'actions') continue;
    for (const planned of checkpoint.plan.actions) {
      if (
        planned.contract.risk !== 'gated_write'
        || checkpoint.toolResults[planned.callId]
        || !run.toolAttempts[`${checkpoint.round}:${planned.callId}`]
      ) continue;
      const id = durableActionId(run.id, checkpoint.round, planned.callId);
      if (!run.actions[id]) ids.add(id);
    }
  }
  return [...ids].sort();
}

/**
 * 为一次模型输入请求生成跨进程稳定的身份。
 *
 * @param runId - 持久 Run ID。
 * @param round - 产生请求的模型轮次。
 * @param toolCallId - 唯一的 `request_input` tool call ID。
 * @returns 不包含问题或回答正文的稳定请求 ID。
 *
 * @remarks
 * 调用方仍须校验当前 wait；稳定 ID 只提供幂等关联，不单独构成恢复权限。
 *
 * @see {@link DurableUserInputWait} for the persisted suspension binding.
 */
export function durableUserInputRequestId(
  runId: string,
  round: number,
  toolCallId: string,
): string {
  return `${runId}:${round}:${toolCallId}:user-input`;
}
