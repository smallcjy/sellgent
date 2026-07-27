/**
 * 内核门面 + 注入边界工厂。
 *
 * Kernel 持有装配好的 Agent + RollbackService + SessionStore，对外只暴露稳定方法集，
 * 内部纯转调既有内核，不旁路控制流。前端拿不到 Agent / RollbackService / store 的直接
 * 引用——写通路被门面收口。createKernel(deps) 是全项目唯一内核装配入口。
 */

import { Agent, type AgentDeps, type AgentUI } from '../agent/loop.js';
import { RollbackService } from '../agent/rollback.js';
import type { Session } from '../agent/history.js';
import type { SessionStore, SessionMeta, SessionHandle } from '../session/sessionStore.js';
import type { LoopResult, RollbackResult } from '../agent/types.js';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { NoopTraceSink, type TraceSink } from '../trace/types.js';
import type { BrowserSessionManager } from '../browser/browserSessionManager.js';
import type { BrowserTaskOutcome } from '../browser/browserTask.js';
import type { SkillAuthoringService } from '../authoring/skillAuthoringService.js';
import type { EphemeralRuntimeInputChannel } from '../authoring/ephemeralRuntimeInputChannel.js';
import type { ExplicitValueDecision, ValueDecisionResult } from '../governance/valueDecisionService.js';
import type { FallbackChoice, ExecutionMode } from '../governance/fallbackGuard.js';
import type { InputPlanEntry, InputPlanGenerator } from '../governance/inputPlan.js';
import { ConversationalInputPlanGenerator } from '../governance/inputPlan.js';
import type { InventoryResult, WorkspaceScope } from '../workspace/types.js';
import { TaskGovernanceRuntime, type WorkspaceStatus } from './taskGovernanceRuntime.js';

/**
 * 注入边界：把原先散落在 index.ts 里手工 new 的依赖收敛为一处显式注入。
 * 字段集 = Agent 循环所需 + 管控透传 + trace。
 */
export interface KernelDeps {
  // ── Agent 循环所需（透传给 AgentDeps，语义不变）──
  llm: AgentDeps['llm'];
  registry: AgentDeps['registry'];
  /**
   * 执行层依赖包（领域无关的薄接缝）。
   * 商品适配边界是 stores.product；RollbackService 也只用商品线（stores.product）。
   */
  stores: AgentDeps['stores'];
  log: AgentDeps['log'];
  ask: AgentDeps['ask'];
  ui: AgentUI;
  sessionStore: SessionStore;
  maxRounds: number;
  budget: number;
  minKeepTurns: number;
  charsPerToken: number;
  // ── 管控（透传，语义不变）──
  policy: AgentDeps['policy'];
  thresholds: AgentDeps['thresholds'];
  rejectStreak: AgentDeps['rejectStreak'];
  // ── 只读 trace 旁路（可选，不传 = NoopTraceSink）──
  trace?: TraceSink;
  executionService?: AgentDeps['executionService'];
  authoringService?: SkillAuthoringService;
  /** Optional browser task owned by this process. */
  browserSession?: BrowserSessionManager;
  /** Managed browser driver used by production governed verification. */
  browserDriver?: import('../platform/browserDriver.js').BrowserDriver;
  /** Process-local channel whose sensitive values are disposed on task close. */
  runtimeInputChannel?: EphemeralRuntimeInputChannel;
  /** Optional strict semantic plan generator; defaults to the conversation model adapter. */
  inputPlanGenerator?: InputPlanGenerator;
  /** Workspace is opt-in; disabled mode keeps the v0.8 conversational path. */
  workspaceEnabled?: boolean;
}

/**
 * 内核门面：把原先散在 index.ts 里的「装配 + 调用」收敛为一道稳定 API。
 * 持有 Agent + RollbackService + SessionStore，对外只暴露稳定方法集，内部纯转调，不旁路控制流。
 * 公开方法集只有「会话生命周期 + run + undo*」——不暴露 store / performWrite / applyRollback
 * 等直写入口，前端无从绕过确认直接写。
 */
export class Kernel {
  constructor(
    private readonly agent: Agent,
    private readonly rollback: RollbackService,
    private readonly sessionStore: SessionStore,
    private readonly browserSession?: BrowserSessionManager,
    private readonly authoringService?: SkillAuthoringService,
    private readonly taskRuntime = new TaskGovernanceRuntime(),
    private readonly workspaceEnabled = false,
  ) {}

  // ── 会话生命周期（转调 Agent）──
  createSession(): Session {
    return this.agent.createSession();
  }
  restoreSession(messages: ChatCompletionMessageParam[]): Session {
    return this.agent.restoreSession(messages);
  }

  // ── 续接会话决策（归档/时间戳仍在 SessionStore）──
  async hasPreviousSession(): Promise<boolean> {
    return this.sessionStore.exists();
  }
  /** 载入上次会话；空/损坏返回 null（CLI 据此降级新建）。 */
  async loadPreviousSession(): Promise<Session | null> {
    const restored = await this.sessionStore.load();
    if (!restored) return null;
    return this.agent.restoreSession(restored);
  }
  async archivePreviousSession(): Promise<void> {
    await this.sessionStore.archive();
  }

  // ── 具名多会话（纯转调 SessionStore 新方法）──
  /** 列出所有会话元信息（CLI `sessions` 命令 / 启动列表选择用）。 */
  async listSessions(): Promise<SessionMeta[]> {
    return this.sessionStore.list();
  }
  /** 按 id 加载并恢复为可续操作的 Session；找不到 / 损坏 → null（安全降级，CLI 据此提示）。 */
  async loadSessionById(id: string): Promise<Session | null> {
    const restored = await this.sessionStore.loadById(id);
    if (!restored) return null;
    return this.agent.restoreSession(restored);
  }
  /** 新建具名会话（未传 name 时 SessionStore 内部走确定性派生）；返回新 Session 供 CLI 切换持有。 */
  async createNamedSession(name?: string): Promise<{ handle: SessionHandle; session: Session }> {
    const handle = await this.sessionStore.create(name);
    return { handle, session: this.agent.createSession() };
  }

  // ── Governed task lifecycle (Kernel exclusively owns the runtime) ──
  openWorkspace(scope: WorkspaceScope): WorkspaceStatus {
    return this.taskRuntime.openWorkspace(scope);
  }
  workspaceStatus(): WorkspaceStatus {
    return this.workspaceEnabled ? this.taskRuntime.workspaceStatus() : { kind: 'disabled', taskState: this.taskRuntime.taskState };
  }
  taskId(): string { return this.taskRuntime.taskId; }
  currentWorkspaceInventory(): InventoryResult | undefined { return this.taskRuntime.currentInventory; }
  currentInputPlan(): readonly InputPlanEntry[] { return this.taskRuntime.currentInputPlan; }
  refreshWorkspace(signal?: AbortSignal): Promise<InventoryResult> {
    return this.taskRuntime.refreshWorkspace(signal);
  }
  buildOrRefreshInputPlan(candidate?: unknown, signal?: AbortSignal, goal?: string): Promise<readonly InputPlanEntry[]> {
    return this.taskRuntime.buildOrRefreshInputPlan(candidate, signal, goal);
  }
  editProposal(input: { semanticInputId: string; expectedRevision: number; value: unknown }) {
    return this.taskRuntime.editProposal(input);
  }
  acceptProposalRevision(input: { semanticInputId: string; proposalRevision: number; expectedDecisionRevision: number }, actor: { kind: 'current_user'; actorId: string }): ValueDecisionResult {
    return this.taskRuntime.acceptProposalRevision(input, actor);
  }
  recordValueDecisions(inputs: readonly ExplicitValueDecision[], actor: { kind: 'current_user'; actorId: string }): readonly ValueDecisionResult[] {
    return this.taskRuntime.recordValueDecisions(inputs, actor);
  }
  chooseExecutionMode(choice?: FallbackChoice): ExecutionMode {
    return this.taskRuntime.chooseExecutionMode(choice, this.workspaceEnabled);
  }
  chooseWorkspaceFallback(): ExecutionMode {
    return this.workspaceEnabled ? this.taskRuntime.chooseFallback() : this.taskRuntime.chooseExecutionMode(undefined, false);
  }
  beginRecoveryCycle(signal?: AbortSignal): Promise<WorkspaceStatus> {
    return this.taskRuntime.beginRecoveryCycle(signal);
  }
  closeTask(): { readonly abandoned: boolean } {
    const abandoned = this.taskRuntime.hasUnresolvedOrPendingState;
    this.taskRuntime.close();
    return { abandoned };
  }
  cancelTask(): void {
    this.taskRuntime.close('cancelled');
  }

  // ── 一轮驱动（转调 Agent.runTurn，控制流原样；trace 旁路由 Agent 内部 emit）──
  run(
    session: Session,
    instruction: string,
    signal?: AbortSignal,
  ): Promise<LoopResult> {
    return this.agent.runTurn(session, instruction, signal);
  }

  async closeBrowserTask(outcome?: BrowserTaskOutcome): Promise<BrowserTaskOutcome | undefined> {
    if (!this.browserSession) return outcome;
    const terminal = outcome ?? { status: 'completed', reason: 'completed' };
    if (terminal.status === 'completed') this.browserSession.complete();
    else this.browserSession.fail();
    await this.browserSession.close();
    return terminal;
  }

  cancelAuthoring(): void {
    this.authoringService?.cancelAndDispose();
  }

  // ── 回滚（转调 RollbackService，不旁路控制流）──
  undoLast(signal?: AbortSignal): Promise<RollbackResult> {
    return this.rollback.rollbackLast(signal);
  }
  undoSession(signal?: AbortSignal): Promise<RollbackResult> {
    return this.rollback.rollbackSession(signal);
  }
}

/**
 * 唯一内核装配入口。只接已造好的依赖（loadConfig + 造实现仍在 index.ts）；
 * 测试可直接传桩 deps。
 * @param sessionStartIndex 'undo session' 的本进程起点，由 index.ts 算好传入。
 */
export function createKernel(
  deps: KernelDeps,
  sessionStartIndex: number,
): Kernel {
  // 未注入 trace 时用 no-op 实现，保证 Agent / RollbackService 拿到的 trace 恒非空
  const trace = deps.trace ?? new NoopTraceSink();

  const taskRuntime = new TaskGovernanceRuntime({ runtimeInputChannel: deps.runtimeInputChannel, log: deps.log, browserSession: deps.browserSession, browserDriver: deps.browserDriver, inputPlanGenerator: deps.inputPlanGenerator ?? new ConversationalInputPlanGenerator(deps.llm) });
  if (deps.executionService) deps.executionService.attachGovernance(taskRuntime.createExecutionRuntime(deps.workspaceEnabled ?? false));

  const agent = new Agent({
    llm: deps.llm,
    registry: deps.registry,
    stores: deps.stores,
    log: deps.log,
    ask: deps.ask,
    ui: deps.ui,
    maxRounds: deps.maxRounds,
    sessionStore: deps.sessionStore,
    budget: deps.budget,
    minKeepTurns: deps.minKeepTurns,
    charsPerToken: deps.charsPerToken,
    policy: deps.policy,
    thresholds: deps.thresholds,
    rejectStreak: deps.rejectStreak,
    trace,
    executionService: deps.executionService,
    authoringService: deps.authoringService,
    governedActionForToolCall: (toolName, rawArguments) => taskRuntime.governedActionForToolCall(toolName, rawArguments),
    workspaceActive: () => deps.workspaceEnabled === true && taskRuntime.workspaceScope !== undefined,
  });

  const rollback = new RollbackService(
    {
      store: deps.stores.product,
      orderStore: deps.stores.order, // 订单条目可逆性委托订单适配器判断（履约动作恒不可逆，回滚请求会被拒绝）
      log: deps.log,
      ask: deps.ask,
      ui: deps.ui,
      policy: deps.policy,
      thresholds: deps.thresholds,
      trace,
    },
    sessionStartIndex,
  );

  return new Kernel(
    agent,
    rollback,
    deps.sessionStore,
    deps.browserSession,
    deps.authoringService,
    taskRuntime,
    deps.workspaceEnabled ?? false,
  );
}
