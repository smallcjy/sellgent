/**
 * 内核门面 + 注入边界工厂（v0.1.0，实现计划 §4.3）—— 本版主角之一。
 *
 * Kernel 持有装配好的 Agent + RollbackService + SessionStore，对外只暴露稳定方法集，
 * 内部纯转调既有内核（不旁路控制流，不变量 1）。前端拿不到 Agent / RollbackService /
 * store 的直接引用——写通路被门面收口（不变量 2）。createKernel(deps) 是全项目唯一内核
 * 装配入口（照搬三样本「构造关进唯一工厂」共识）。
 */

import { Agent, type AgentDeps, type AgentUI } from '../agent/loop.js';
import { RollbackService } from '../agent/rollback.js';
import type { Session } from '../agent/history.js';
import type { SessionStore, SessionMeta, SessionHandle } from '../session/sessionStore.js';
import type { LoopResult, RollbackResult } from '../agent/types.js';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { NoopTraceSink, type TraceSink } from '../trace/types.js';

/**
 * 注入边界（不变量 2）：把现 index.ts 散落手工 new 的依赖收敛为一处显式注入。
 * 字段集 = Agent 循环所需 + 管控（v0.0.6 透传，语义不变）+ 本版新增 trace。
 */
export interface KernelDeps {
  // ── Agent 循环所需（透传给 AgentDeps，语义不变）──
  llm: AgentDeps['llm'];
  registry: AgentDeps['registry'];
  /**
   * 执行层依赖包（v0.3.2：store → stores，领域无关薄接缝）。
   * 商品适配边界仍是 stores.product；RollbackService 仍只用商品线（stores.product）。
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
  // ── 管控（v0.0.6，透传，语义不变）──
  policy: AgentDeps['policy'];
  thresholds: AgentDeps['thresholds'];
  rejectStreak: AgentDeps['rejectStreak'];
  // ── 本版新增：只读 trace 旁路（可选，不传 = NoopTraceSink）──
  trace?: TraceSink;
}

/**
 * 内核门面（本版新增）：把现散在 index.ts 的「装配 + 调用」收敛为一道稳定 API。
 * 持有 Agent + RollbackService + SessionStore，对外只暴露稳定方法集，内部纯转调（不变量 1）。
 * 公开方法集只有「会话生命周期 + run + undo*」——不暴露 store / performWrite / applyRollback
 * 等直写入口，前端无从绕过确认直写（不变量 2 / NF-1.2 / 验收 4）。
 */
export class Kernel {
  constructor(
    private readonly agent: Agent,
    private readonly rollback: RollbackService,
    private readonly sessionStore: SessionStore,
  ) {}

  // ── 会话生命周期（转调 Agent，不变量 1）──
  createSession(): Session {
    return this.agent.createSession();
  }
  restoreSession(messages: ChatCompletionMessageParam[]): Session {
    return this.agent.restoreSession(messages);
  }

  // ── 续接会话决策（吸收 CLI 现持的 resolveSession 逻辑，spec §6 定档；归档/时间戳仍在 SessionStore）──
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

  // ── 具名多会话（v0.4.1，§4.5，纯转调 SessionStore 新方法，不变量 5/6）──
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

  // ── 一轮驱动（转调 Agent.runTurn，控制流原样；trace 旁路由 Agent 内部 emit，不变量 1/3）──
  run(
    session: Session,
    instruction: string,
    signal?: AbortSignal,
  ): Promise<LoopResult> {
    return this.agent.runTurn(session, instruction, signal);
  }

  // ── 回滚（转调 RollbackService，不旁路控制流，不变量 1）──
  undoLast(signal?: AbortSignal): Promise<RollbackResult> {
    return this.rollback.rollbackLast(signal);
  }
  undoSession(signal?: AbortSignal): Promise<RollbackResult> {
    return this.rollback.rollbackSession(signal);
  }
}

/**
 * 注入边界工厂（不变量 2，本版唯一内核装配入口）。只接已造好的依赖
 * （loadConfig + 造实现仍在 index.ts，spec §6 定档）；测试可直接传桩 deps（NF-5.1）。
 * @param sessionStartIndex 'undo session' 本进程起点（v0.0.5 语义），由 index.ts 算好传入。
 */
export function createKernel(
  deps: KernelDeps,
  sessionStartIndex: number,
): Kernel {
  // 关闭/未注入 = no-op，Agent / RollbackService 拿到的 trace 恒非空，控制流不变（验收 8）。
  const trace = deps.trace ?? new NoopTraceSink();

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
    trace, // ★ 本版新增旁路 sink，Agent 内部 safeEmit
  });

  const rollback = new RollbackService(
    {
      store: deps.stores.product,
      orderStore: deps.stores.order, // ★ v0.3.2 MOAT：订单条目可逆性委托订单适配器（履约恒不可逆→refused）
      log: deps.log,
      ask: deps.ask,
      ui: deps.ui,
      policy: deps.policy,
      thresholds: deps.thresholds,
      trace, // ★ 同一 sink
    },
    sessionStartIndex,
  );

  return new Kernel(agent, rollback, deps.sessionStore);
}
