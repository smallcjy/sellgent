import type { LlmClient } from '../llm/client.js';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { ToolRegistry, Tool, StoreBundle } from '../tools/registry.js';
import type { Product } from '../domain/pageContext.js';
import { OperationLog } from '../logging/operationLog.js';
import {
  confirmOperation,
  confirmStrong,
  decoratePreviewWithRisk,
  askBatchChoice,
  type AskFn,
  type BatchChoice,
  type OperationPreview,
} from '../confirm/confirm.js';
import { Session } from './history.js';
import type { SessionStore } from '../session/sessionStore.js';
import type { LoopResult, PreparedCall, ToolCall, GateResult } from './types.js';
import { classifyLlmError } from '../llm/errors.js';
import type { RetryInfo } from '../llm/retry.js';
import { isAbortError } from './interrupt.js';
import type { Policy } from './policy.js';
import { gateDecision, escalate, intentKey, type RiskThresholds } from './gate.js';
import type { RejectStreak } from './rejectStreak.js';
import type { TraceSink } from '../trace/types.js';
import { NoopTraceSink } from '../trace/types.js';
import { TraceEmitter } from '../trace/emitter.js';
import { digestInstruction } from '../trace/redact.js';
import { UnknownWriteError } from '../platform/writeOutcome.js';
import { ToolExecutionService } from '../tools/executionService.js';
import { randomUUID } from 'node:crypto';
import type { BrowserSessionState } from '../browser/sessionTypes.js';
import { SensitiveInputGuard } from '../authoring/sensitiveInputGuard.js';
import type { SkillAuthoringService } from '../authoring/skillAuthoringService.js';
import type { GovernedSemanticActionInput } from '../governance/actionBinder.js';

/** UI 回调：让关键步骤对用户可见。CLI 注入真实输出，测试注入收集器。 */
export interface AgentUI {
  /** LLM 的文字回复（非流式或流式收尾的完整文本）。 */
  onAssistantText(text: string): void;
  /** 流式文字增量，边到边输出。 */
  onAssistantTextDelta(delta: string): void;
  /** 解析出的工具调用（执行前）。 */
  onToolCall(name: string, args: unknown): void;
  /** 工具执行结果反馈。 */
  onToolResult(name: string, summary: string): void;
  /** 重试进度（用户能看到正在重试）。 */
  onRetry(info: RetryInfo): void;
  /** 系统提示 / 错误。 */
  onNotice(text: string): void;
  /** Browser lifecycle status; implementation receives only redacted text. */
  onBrowserState?(state: BrowserSessionState, message: string): void;
}

export interface AgentDeps {
  llm: LlmClient;
  registry: ToolRegistry;
  /** 执行层依赖包：商品写走 stores.product；订单写工具经 loadCurrent 自供 current。 */
  stores: StoreBundle;
  log: OperationLog;
  ask: AskFn;
  ui: AgentUI;
  maxRounds: number;
  /** 会话存储：每轮结束追加落盘，使进程退出后可恢复。 */
  sessionStore: SessionStore;
  /** 上下文 token 预算 = 窗口 − 输出安全余量。 */
  budget: number;
  /** 至少保留的最近回合数。 */
  minKeepTurns: number;
  /** 字符折算系数，透传给裁剪估算。 */
  charsPerToken: number;
  /** 放行策略：可注入的纯裁决函数，循环只认接口、不认实现。切策略不改循环代码。 */
  policy: Policy;
  /** 风险阈值（经 config 注入；硬门数值可调、硬门本身不可关）。 */
  thresholds: RiskThresholds;
  /** 拒绝累计：同一意图连续拒绝达阈值停派发、回退人工。 */
  rejectStreak: RejectStreak;
  /**
   * 只读 trace 旁路：可选，不传 = NoopTraceSink。
   * 内核仅在关键检查点旁路 emit，emit 失败被吞、绝不影响控制流。
   */
  trace?: TraceSink;
  /** Optional prebuilt service for browser-enabled runtime composition. */
  executionService?: ToolExecutionService;
  /** Optional session-scoped authoring lifecycle. */
  authoringService?: SkillAuthoringService;
  /** Shared entrance guard: rejected input never reaches history, LLM, or trace. */
  sensitiveInputGuard?: SensitiveInputGuard;
  /** Kernel-owned semantic context builder for model tool calls in an active Workspace. */
  governedActionForToolCall?: (toolName: string, rawArguments: string) => GovernedSemanticActionInput | undefined;
  workspaceActive?: () => boolean;
}

const SYSTEM_PROMPT = `You are an e-commerce operations assistant that helps the user query and modify the price and stock of a single product.
- You can only act on products through the provided tools. Never pretend you changed data directly.
- Changing price or stock are write operations; the system requires explicit user confirmation before executing them. This is the normal flow.
- If the user's instruction is missing required information (e.g. the new price, or which product), ask the user to clarify. Do not guess parameters.
- If a product does not exist or an operation fails, tell the user truthfully. Do not fabricate results.
- Reply in English, concise and clear.`;

export class Agent {
  private readonly deps: AgentDeps;
  /** 只读 trace 发射器：恒非空，关闭 = NoopTraceSink。失败通知接 ui.onNotice（fail-safe）。 */
  private readonly trace: TraceEmitter;
  private readonly sensitiveInputGuard: SensitiveInputGuard;

  constructor(deps: AgentDeps) {
    this.deps = deps;
    this.trace = new TraceEmitter(
      deps.trace ?? new NoopTraceSink(),
      (msg) => deps.ui.onNotice(msg),
    );
    this.sensitiveInputGuard = deps.sensitiveInputGuard ?? new SensitiveInputGuard();
  }

  /** 创建一段新会话（仅 system；多轮共享一个 Session 实例）。 */
  createSession(): Session {
    return Session.create(SYSTEM_PROMPT);
  }

  /**
   * 从盘恢复的全量历史重建会话。
   * 以当前 SYSTEM_PROMPT 为准替换历史里的旧 system（防版本间 system 变更）。
   */
  restoreSession(messages: ChatCompletionMessageParam[]): Session {
    return Session.restore(SYSTEM_PROMPT, messages);
  }

  /**
   * 处理用户一条指令，跑 agent 循环直到 LLM 不再调用工具或触发兜底。
   * @param rawInstruction 本轮用户原始自然语言指令（用于日志）。
   * @param signal 取消信号：内核每轮重建并注入，在安全检查点查 aborted；
   *   不传 = 永不取消。中断绝不切开单次写。
   */
  async runTurn(
    session: Session,
    rawInstruction: string,
    signal?: AbortSignal,
  ): Promise<LoopResult> {
    const { llm, registry, ui, maxRounds, budget, minKeepTurns, charsPerToken } =
      this.deps;
    const admission = this.sensitiveInputGuard.assess(rawInstruction);
    if (admission.kind === 'rejected') {
      ui.onNotice(admission.message);
      return { stopReason: 'error', message: admission.message };
    }
    session.addUser(rawInstruction);
    const tools = registry.toOpenAITools();
    let browserTaskObserved = false;

    // 旁路：本轮开始（指令脱敏摘要后入轨迹，凭证绝不入 trace）。
    this.trace.emit({
      type: 'turn_start',
      instructionDigest: digestInstruction(rawInstruction),
    });

    for (let round = 1; round <= maxRounds; round++) {
      // 已取消则不再发起新一轮。
      if (signal?.aborted) return this.abortTurn(session);

      // 发往 LLM 的视图 = 按 token 预算裁剪全量历史（裁剪只改视图、不改 full）。
      const { view, trimmed } = session.viewForLlm({
        budget,
        minKeepTurns,
        charsPerToken,
      });
      if (trimmed) {
        // 每轮裁剪都提示一次。
        ui.onNotice('Trimmed early history to fit the context budget.');
      }

      let retried = false;
      let response;
      try {
        response = await llm.chat(view, tools, {
          signal, // 透传 SDK 请求级取消
          onTextDelta: (d) => ui.onAssistantTextDelta(d), // 流式文字边到边
          onRetry: (info) => {
            retried = true; // 旁路标记本轮发生过重试（trace 用）
            ui.onRetry(info); // 重试进度可见
          },
        });
      } catch (err) {
        // 消歧用户取消 vs 普通失败：真 aborted → aborted 语义；
        // 否则走既有错误分类（超时仍归 retryable，行为不变）。
        if (isAbortError(err) || signal?.aborted) {
          return this.abortTurn(session);
        }
        // LLM 请求最终失败（重试耗尽 / 不可重试）：分类给差异化提示后安全终止本轮。
        // 失败发生在 LLM 请求阶段，根本没走到工具执行。
        const cls = classifyLlmError(err);
        ui.onNotice(`LLM request failed [${cls.kind}]: ${cls.message}`);
        // 即便本轮异常终止，已进 full 的本轮新增消息仍落盘（崩溃可恢复）。
        await this.persistTurn(session);
        this.trace.emit({ type: 'turn_stop', stopReason: 'error' }); // 旁路
        return { stopReason: 'error', message: cls.message };
      }

      // 旁路：本轮一次 LLM 调用已返回（round + 裁剪/重试标记，无请求/响应原文）。
      this.trace.emit({ type: 'llm_call', round, trimmed, retried });

      session.addAssistant(response.raw);

      if (response.text) {
        ui.onAssistantText(response.text);
      }

      // 停止条件：LLM 不再调用工具 → 正常终止。浏览器工具在成功执行时
      // 已产出 completed outcome；browserTaskObserved 只说明本轮用过浏览器，
      // 不能把随后的自然语言总结误判成 target_not_achieved。
      if (response.toolCalls.length === 0) {
        await this.persistTurn(session);
        this.trace.emit({ type: 'turn_stop', stopReason: 'completed' }); // 旁路
        return {
          stopReason: 'completed',
          ...(browserTaskObserved ? { browserOutcome: { status: 'completed', reason: 'completed' } as const } : {}),
        };
      }

      const dispatch = await this.dispatchTurn(response.toolCalls, session, rawInstruction, signal);
      browserTaskObserved ||= dispatch.browserTaskObserved;
      const browserOutcome = dispatch.browserOutcome;
      if (browserOutcome && browserOutcome.status !== 'completed') {
        await this.persistTurn(session);
        this.trace.emit({ type: 'turn_stop', stopReason: browserOutcome.status === 'cancelled' ? 'aborted' : 'error' });
        return { stopReason: browserOutcome.status === 'cancelled' ? 'aborted' : 'error', browserOutcome, message: browserOutcome.reason };
      }

      // 分派后命中取消 → 停止派发后续轮、收尾。
      if (signal?.aborted) return this.abortTurn(session);
    }

    // 超过最大轮数兜底。
    ui.onNotice(
      `Reached the maximum number of loop rounds (${maxRounds}); stopped safely to prevent an abnormal loop.`,
    );
    await this.persistTurn(session);
    this.trace.emit({ type: 'turn_stop', stopReason: 'max_rounds' }); // 旁路
    return { stopReason: 'max_rounds', ...(browserTaskObserved ? { browserOutcome: { status: 'failed', reason: 'target_not_achieved' } } : {}) };
  }

  /**
   * 中断收尾：本轮已进 full 的消息照常落盘（保持一致状态），给明确英文提示。
   * 被取消的写已在分派阶段记 cancelled、已落地的写记 executed，
   * 故不存在"写了一半 / 审计缺记"——这里只做落盘 + 提示。
   */
  private async abortTurn(session: Session): Promise<LoopResult> {
    await this.persistTurn(session);
    this.deps.ui.onNotice(
      'Interrupted; stopped safely. No partial writes were made.',
    );
    this.trace.emit({ type: 'turn_stop', stopReason: 'aborted' }); // 旁路
    return { stopReason: 'aborted' };
  }

  /**
   * 落盘本轮新增消息（每轮结束 / 异常终止时调用，append-only）。
   * 落盘失败安全：发提示但不中断、不触发任何写重放——落盘是会话状态层的副作用。
   */
  private async persistTurn(session: Session): Promise<void> {
    const pending = session.pendingAppend();
    if (pending.length === 0) return;
    try {
      await this.deps.sessionStore.append(pending);
    } catch {
      this.deps.ui.onNotice('Failed to persist session; continuing in-memory.');
    }
  }

  /**
   * 一轮内分派：准备 → 分区 → 读并行 / 写串行批确认 → 保序回写。
   */
  private async dispatchTurn(
    toolCalls: ToolCall[],
    session: Session,
    rawInstruction: string,
    signal?: AbortSignal,
  ): Promise<{ browserOutcome?: import('../browser/browserTask.js').BrowserTaskOutcome; browserTaskObserved: boolean }> {
    const results = new Map<string, string>();
    const service = this.executionService();
    const runId = `conversation-${randomUUID()}`;
    let browserOutcome: import('../browser/browserTask.js').BrowserTaskOutcome | undefined;
    let browserTaskObserved = false;
    const requests = toolCalls.map((call) => {
      const tool = this.deps.registry.get(call.name);
      if (tool) browserTaskObserved ||= isBrowserLifecycleTool(tool.name);
      if (tool) this.trace.emit({ type: 'tool_dispatch', toolName: tool.name, kind: tool.kind });
      this.deps.ui.onToolCall(call.name, redactCliToolArguments(call.name, call.rawArguments));
      const governedAction = this.deps.governedActionForToolCall?.(call.name, call.rawArguments);
      return {
        actionId: randomUUID(),
        runId,
        source: { kind: 'conversation' as const, goalDigest: digestInstruction(rawInstruction) },
        rawInstructionDigest: digestInstruction(rawInstruction),
        toolCallId: call.id,
        toolName: call.name,
        rawArguments: call.rawArguments,
        ...(governedAction ? { governedAction } : {}),
        signal,
      };
    });

    const executed = await service.execute(requests);
    for (let index = 0; index < toolCalls.length; index++) {
      const result = executed[index];
      browserTaskObserved ||= result.browserOutcome !== undefined;
      browserOutcome ??= result.browserOutcome;
      this.deps.ui.onToolResult(toolCalls[index].name, result.content);
      results.set(toolCalls[index].id, result.content);
    }
    this.writeBackResults(toolCalls, session, results);
    return { browserOutcome, browserTaskObserved };
  }

  private executionService(): ToolExecutionService {
    if (this.deps.executionService) return this.deps.executionService;
    const toolDeps: import('../tools/registry.js').ToolDeps = {
      ...this.deps.stores, llm: this.deps.llm, registry: this.deps.registry,
      authoringService: this.deps.authoringService, ask: this.deps.ask,
    };
    const service = new ToolExecutionService({
      registry: this.deps.registry,
      toolDeps,
      policy: this.deps.policy,
      thresholds: this.deps.thresholds,
      ask: this.deps.ask,
      log: this.deps.log,
      control: { authorize: (_tool, _permit, signal) => signal?.aborted
        ? { status: 'cancelled', reason: 'interrupted', content: 'The operation was interrupted before execution; no changes were made.' }
        : { ok: true } },
    });
    toolDeps.executionService = service;
    return service;
  }

  /** 按 LLM 原始顺序回写每个 toolCall 的结果（每项必有结果，含 cancelled 文本）。 */
  private writeBackResults(
    toolCalls: ToolCall[],
    session: Session,
    results: Map<string, string>,
  ): void {
    for (const call of toolCalls) {
      session.addToolResult(
        call.id,
        results.get(call.id) ?? 'Error: no result produced.',
      );
    }
  }

  /**
   * 准备段：解析 + 校验，产出可执行的 PreparedCall 或即时错误。
   * 不执行任何工具——让分区能在执行前拿到 kind，失败安全在此天然成立。
   */
  private async prepareCall(call: ToolCall): Promise<PreparedCall> {
    const { registry, ui } = this.deps;

    const tool = registry.get(call.name);
    if (!tool) {
      const msg = `Unknown tool: ${call.name}`;
      ui.onNotice(msg);
      return { ok: false, id: call.id, error: `Error: ${msg}` };
    }

    let raw: unknown;
    try {
      raw = JSON.parse(call.rawArguments || '{}');
    } catch {
      const msg = `Tool ${call.name} arguments are not valid JSON; execution rejected.`;
      ui.onNotice(msg);
      return { ok: false, id: call.id, error: `Error: ${msg}` };
    }

    const parsed = tool.argsSchema.safeParse(raw);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
        .join('; ');
      const msg = `Tool ${call.name} argument validation failed: ${detail}`;
      ui.onNotice(msg);
      return {
        ok: false,
        id: call.id,
        error: `Error: ${msg} (ask the user to clarify before retrying; do not guess parameters)`,
      };
    }

    ui.onToolCall(call.name, parsed.data); // 解析出的工具调用对用户可见
    return { ok: true, id: call.id, tool, args: parsed.data };
  }

  /** read 工具：直接执行，不记日志、不确认。total 函数，永不外抛（Promise.all 安全前提）。 */
  private async executeRead(tool: Tool<any>, args: any): Promise<string> {
    const { stores, llm, registry, ui } = this.deps;
    try {
      throw new Error('Legacy read dispatch is unavailable');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ui.onToolResult(tool.name, `Failed: ${msg}`);
      return `Error: ${msg}`;
    }
  }

  /**
   * 写批编排 —— 写严格串行，绝不并行。
   * 先实时查 store 构造每项预览（当前值取 store，不取 LLM 值，避免幻觉污染），
   * 再对每项跑 gateDecision（定级 → 硬门 → 策略 → 后置改写），按四态 decision 选确认强度；
   * 拒绝累计 +1 / 清零 / 达阈值停派发该意图。批量整体强度取批内最高 effectiveRisk。
   * 裁决插在「确认之前」：不触碰中断检查点⑤、不改 performWrite、不改既有确认原语对外语义。
   */
  private async executeWriteBatch(
    writes: Array<Extract<PreparedCall, { ok: true }>>,
    rawInstruction: string,
    results: Map<string, string>,
    signal?: AbortSignal,
  ): Promise<void> {
    if (writes.length === 0) return;

    const { ask, policy, thresholds, rejectStreak, ui } = this.deps;

    // 实时查当前值：商品不存在的项预览阶段即标记，落地阶段直接失败（不并入需确认集）。
    // current 来源三分：工具自供（订单）优先，否则回落到商品 store。
    const items = await Promise.all(
      writes.map(async (w) => {
        if (w.tool.loadCurrent) {
          // 自供 current（订单）：current 可能为 undefined（fail-closed 偏严），仍进 valid → 裁决门。
          return {
            w,
            current: (await w.tool.loadCurrent(w.args, { ...this.deps.stores, llm: this.deps.llm, registry: this.deps.registry })) as
              | Product
              | undefined,
            hasOwnCurrent: true,
          };
        }
        // 商品默认分支：null → invalid「商品不存在」。
        return {
          w,
          current: await this.deps.stores.product.get(w.args.productId as string),
          hasOwnCurrent: false,
        };
      }),
    );
    // 用 hasOwnCurrent 标志（非 current 真值）分区：订单 current=undefined 仍 valid → 进裁决门 fail-closed；
    // 商品 current=null 才 invalid →「商品不存在」。
    const valid = items.filter((it) => it.hasOwnCurrent || it.current); // 可预览可确认
    const invalid = items.filter((it) => !it.hasOwnCurrent && !it.current); // 商品不存在 → 直接 failed

    // 不存在项：零变更、记 failed、回写错误（失败隔离，与其它项互不影响）。
    for (const it of invalid) {
      results.set(it.w.id, await this.performWriteFailure(it.w, rawInstruction));
    }

    if (valid.length === 0) return;

    // ── 每项求裁决（定级 → 硬门 → 策略 → 后置改写）。先于批量确认，用于批量整体强度 + 风险标注。──
    const gated = valid.map((it) => {
      const gate = gateDecision(
        it.w.tool,
        it.w.args,
        it.current ?? undefined,
        policy,
        thresholds,
      );
      // 预览：工具自供 → 用之；缺省（商品写）→ 既有 buildPreview。
      const basePreview =
        it.w.tool.buildPreview?.(it.w.args, it.current) ??
        buildPreview(it.w.tool.name, it.w.args, it.current!);
      return {
        ...it,
        gate,
        // 预览带风险标注；硬门命中追加 manual-required 说明。
        preview: decoratePreviewWithRisk(basePreview, gate.effectiveRisk, gate.sensitive),
      };
    });

    // 批量整体强度 = 批内最高 effectiveRisk（宁严勿松）。
    const batchRisk = gated.reduce<'low' | 'medium' | 'high'>(
      (m, g) => escalate(m, g.gate.effectiveRisk),
      'low',
    );

    // 多写：askBatchChoice 取三态（汇总按 batchRisk 标注）。单写：直接逐项裁决（不走重型三态）。
    let choice: BatchChoice;
    if (gated.length === 1) {
      choice = 'review_each';
    } else {
      const summaryPreviews = gated.map((g) =>
        decoratePreviewWithRisk(g.preview, batchRisk, g.gate.sensitive),
      );
      choice = await askBatchChoice(summaryPreviews, ask);
    }

    if (choice === 'cancel') {
      // 整批零变更，逐项记 cancelled + 拒绝累计 +1。
      for (const g of gated) {
        // targetId = productId ?? orderId，订单批量（多个不同 orderId）各自独立计入拒绝累计。
        const targetId = (g.w.args.productId ?? g.w.args.orderId) as string;
        const key = intentKey(rawInstruction, g.w.tool.name, targetId);
        rejectStreak.bump(key);
        results.set(g.w.id, await this.recordCancelled(g.w, g.current!, rawInstruction, g.gate));
        this.emitGateDecision(g.w.tool.name, g.gate, false); // 旁路：放行结果已定后
      }
      return;
    }

    // approve all / review each：写严格串行逐个落地，每项独立裁决、独立留痕。
    for (const g of gated) {
      // targetId = productId ?? orderId，订单批量（多个不同 orderId）各自独立计入拒绝累计。
      const targetId = (g.w.args.productId ?? g.w.args.orderId) as string;
      const key = intentKey(rawInstruction, g.w.tool.name, targetId);

      // 检查点⑤：单项写落地之前查 signal.aborted（绝不切开 performWrite 内的 store 调用）。
      // 被取消的剩余项记 cancelled（零副作用）。中断优先于拒绝累计。
      if (signal?.aborted) {
        results.set(g.w.id, await this.recordCancelled(g.w, g.current!, rawInstruction, g.gate));
        this.emitGateDecision(g.w.tool.name, g.gate, false); // 旁路
        continue;
      }

      // 拒绝累计回退：该意图已达阈值 → 停派发、回退人工、不自动执行。
      if (rejectStreak.shouldFallback(key)) {
        ui.onNotice(
          'This operation was rejected repeatedly; please confirm explicitly whether to proceed.',
        );
        results.set(g.w.id, await this.recordCancelled(g.w, g.current!, rawInstruction, g.gate));
        this.emitGateDecision(g.w.tool.name, g.gate, false); // 旁路
        continue;
      }

      // ── 按四态 decision 选确认强度（替换固定 y/N）──
      const confirmed = await this.confirmByDecision(g.gate.decision, g.preview, choice);

      if (confirmed) {
        rejectStreak.reset(key); // 放行清零连续计数
        results.set(
          g.w.id,
          await this.performWrite(g.w, g.current!, rawInstruction, g.gate),
        );
      } else {
        rejectStreak.bump(key); // 拒绝累计 +1
        results.set(g.w.id, await this.recordCancelled(g.w, g.current!, rawInstruction, g.gate));
      }
      // 旁路：在 performWrite / recordCancelled 已执行之后才记 executed——
      //   观测读的是「已发生的放行结果」，与「是否放行」无因果，绝不 fail-open。
      this.emitGateDecision(g.w.tool.name, g.gate, confirmed);
    }
  }

  /**
   * 旁路 emit 一条 gate_decision。在放行结果已定之后调用，
   * emit 与「写是否放行」之间无数据依赖，绝不 fail-open。
   */
  private emitGateDecision(
    toolName: string,
    gate: GateResult,
    executed: boolean,
  ): void {
    this.trace.emit({
      type: 'gate_decision',
      toolName,
      effectiveRisk: gate.effectiveRisk,
      decision: gate.decision,
      sensitive: gate.sensitive,
      executed,
    });
  }

  /**
   * 按四态 decision 选确认强度。复用既有确认执行器，不替换。
   * - auto_approve：免确认（仅未命中硬门的低风险，后置兜底已保证不覆盖硬门项）。
   * - confirm：单次 y/N（批量 approve_all 已在批层满足该强度，故不再追问）。
   * - double_confirm：二次确认；任一道未过即未确认（强度未满足 → 零变更）。
   * - deny：直接拒绝，零确认。
   */
  private async confirmByDecision(
    decision: GateResult['decision'],
    preview: OperationPreview,
    choice: BatchChoice,
  ): Promise<boolean> {
    const { ask } = this.deps;
    switch (decision) {
      case 'auto_approve':
        return true;
      case 'deny':
        return false;
      case 'confirm':
        // 批量 approve_all 已在批层给出 confirm 强度的整体放行；review_each / 单写则逐项问。
        if (choice === 'approve_all') return true;
        return confirmOperation(preview, ask);
      case 'double_confirm':
        // 二次确认：approve_all 下批层已是第一道，仍需 confirmStrong 第二道；
        // review_each / 单写则两道都过才放行。
        if (choice === 'approve_all') return confirmStrong(preview, ask);
        return (
          (await confirmOperation(preview, ask)) && (await confirmStrong(preview, ask))
        );
      default:
        return false; // fail-closed
    }
  }

  /**
   * 落地单个写操作 + 记 executed 日志。
   * 仅在「该项已被确认」分支被调用——写工具 handler 唯一执行通路。
   * current 是确认前实时查得的 store 当前值，作日志 before。
   */
  private async performWrite(
    prepared: Extract<PreparedCall, { ok: true }>,
    current: Product,
    rawInstruction: string,
    gate?: GateResult,
  ): Promise<string> {
    const { stores, llm, registry, ui, log } = this.deps;
    const { tool, args } = prepared;
    try {
      throw new Error('Legacy write dispatch is unavailable');
    } catch (err) {
      // 超时 / 网络断 → unknown：绝不当 executed（before/after 会错）、
      // 绝不当 failed（用户会重下指令造成重复改）。改的只有「写完之后 catch 怎么记账」。
      if (err instanceof UnknownWriteError) {
        ui.onToolResult(
          tool.name,
          'Write may or may not have taken effect (timeout). Verify on the platform.',
        );
        await log.append({
          timestamp: new Date().toISOString(),
          rawInstruction,
          toolCall: { name: tool.name, args },
          // current 对无 loadCurrent 自供值的工具（如 create）可为 undefined，
          // 走 buildSnapshot 钩子兜底，与 executed 分支同源。
          before: tool.buildSnapshot?.(current) ?? snapshot(current), // 写前真实平台值
          // after=目标值但标「未确认生效」，供用户事后人工核对。
          after: { ...targetSnapshot(tool.name, args, current), unconfirmed: true },
          status: 'unknown',
          error: err.message,
          ...(gate ? { risk: gate.effectiveRisk, decision: gate.decision } : {}),
        });
        // 回给循环 / LLM 的文本明确「未知」，绝不报「已改好」，避免 LLM 据此继续编排。
        return 'The write may or may not have taken effect (unknown). Please verify on the platform before retrying.';
      }
      // 既有 failed 分支：业务拒绝 / 鉴权 / 参数 / 商品不存在 —— 原样不动。
      const msg = err instanceof Error ? err.message : String(err);
      ui.onToolResult(tool.name, `Failed: ${msg}`);
      await log.append({
        timestamp: new Date().toISOString(),
        rawInstruction,
        toolCall: { name: tool.name, args },
        before: tool.buildSnapshot?.(current) ?? snapshot(current),
        after: tool.buildSnapshot?.(current) ?? snapshot(current),
        status: 'failed',
        error: msg,
        ...(gate ? { risk: gate.effectiveRisk, decision: gate.decision } : {}),
      });
      return `Error: ${msg}`;
    }
  }

  /** 取消单个写操作：零副作用，仍记 cancelled 日志。 */
  private async recordCancelled(
    prepared: Extract<PreparedCall, { ok: true }>,
    current: Product,
    rawInstruction: string,
    gate?: GateResult,
  ): Promise<string> {
    const { ui, log } = this.deps;
    const { tool, args } = prepared;
    ui.onToolResult(tool.name, 'Cancelled by user; no changes made.');
    await log.append({
      timestamp: new Date().toISOString(),
      rawInstruction,
      toolCall: { name: tool.name, args },
      before: snapshot(current),
      after: snapshot(current),
      status: 'cancelled',
      ...(gate ? { risk: gate.effectiveRisk, decision: gate.decision } : {}),
    });
    return 'The user cancelled this operation; no changes were made.';
  }

  /** 商品不存在的写操作：零变更、记 failed 日志。 */
  private async performWriteFailure(
    prepared: Extract<PreparedCall, { ok: true }>,
    rawInstruction: string,
  ): Promise<string> {
    const { ui, log } = this.deps;
    const { tool, args } = prepared;
    const msg = `Product not found: ${args.productId}`;
    ui.onToolResult(tool.name, `Failed: ${msg}`);
    await log.append({
      timestamp: new Date().toISOString(),
      rawInstruction,
      toolCall: { name: tool.name, args },
      before: null,
      after: null,
      status: 'failed',
      error: msg,
    });
    return `Error: ${msg}`;
  }
}

export function isBrowserLifecycleTool(toolName: string): boolean {
  return toolName === 'navigate_to' || toolName === 'click_element' || toolName === 'fill_field' || toolName === 'execute_skill';
}

export function redactCliToolArguments(toolName: string, rawArguments: string): unknown {
  try {
    return redactSensitiveToolArguments(JSON.parse(rawArguments), toolName);
  } catch {
    return toolName === 'fill_field' ? '<REDACTED FILL ARGUMENTS>' : '<REDACTED INVALID ARGUMENTS>';
  }
}

function redactSensitiveToolArguments(value: unknown, toolName?: string, key?: string): unknown {
  if (toolName === 'fill_field' && key === 'value') return '<REDACTED VALUE>';
  if (key && /(?:password|passcode|token|secret|otp|captcha|verification.?code|auth(?:orization)?)/i.test(key)) {
    return '<REDACTED VALUE>';
  }
  if (Array.isArray(value)) return value.map((item) => redactSensitiveToolArguments(item, toolName));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([name, child]) => [name, redactSensitiveToolArguments(child, toolName, name)]));
}

function snapshot(p: Product): { price: number; stock: number } {
  return { price: p.price, stock: p.stock };
}

/**
 * unknown 态 after 的目标值快照：由写工具 + 参数推出「本想改成什么」。
 * 与 buildPreview 的目标值计算同源——price 取 newPrice、stock 按 mode 算绝对 / 相对，
 * 其余字段沿用 current（未改的维度不变）。供 unknown 留痕「after=目标值 + unconfirmed」。
 */
function targetSnapshot(
  toolName: string,
  args: any,
  current: Product,
): Record<string, unknown> {
  // 无 current 可依附的工具（如 create，loadCurrent 恒供 undefined）
  // 不猜字段，用可区分的 pending 标记，呼应 buildSnapshot 的 {entity:'none'} 范式。
  if (current === undefined || current === null) {
    return { entity: 'pending-create' };
  }
  if (toolName === 'update_price') {
    return { price: Number(args.newPrice), stock: current.stock };
  }
  if (toolName === 'update_stock') {
    const target =
      args.mode === 'absolute'
        ? Number(args.value)
        : current.stock + Number(args.value);
    return { price: current.price, stock: target };
  }
  return snapshot(current); // 未知写工具：保守取当前值
}

/** 根据写工具与参数构造确认预览。 */
function buildPreview(
  toolName: string,
  args: any,
  current: Product,
): OperationPreview {
  if (toolName === 'update_price') {
    return {
      kind: 'product',
      action: 'Update price',
      productId: current.id,
      productTitle: current.title,
      field: 'Price',
      currentValue: `¥${current.price.toFixed(2)}`,
      targetValue: `¥${Number(args.newPrice).toFixed(2)}`,
    };
  }
  if (toolName === 'update_stock') {
    const target =
      args.mode === 'absolute'
        ? Number(args.value)
        : current.stock + Number(args.value);
    return {
      kind: 'product',
      action: 'Update stock',
      productId: current.id,
      productTitle: current.title,
      field: 'Stock',
      currentValue: `${current.stock} units`,
      targetValue: `${target} units`,
    };
  }
  // 兜底：未知写工具仍给出可读预览。
  return {
    kind: 'product',
    action: toolName,
    productId: current.id,
    productTitle: current.title,
    field: 'Value',
    currentValue: JSON.stringify(snapshot(current)),
    targetValue: JSON.stringify(args),
  };
}
