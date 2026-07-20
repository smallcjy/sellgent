import type { LlmClient } from '../llm/client.js';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { ToolRegistry, Tool, StoreBundle } from '../tools/registry.js';
import type { Product } from '../domain/product.js';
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

/** UI 回调：让关键步骤对用户可见（NF-4.1）。CLI 注入真实输出，测试注入收集器。 */
export interface AgentUI {
  /** LLM 的文字回复（非流式或流式收尾的完整文本）。 */
  onAssistantText(text: string): void;
  /** 流式文字增量，边到边输出（v0.0.2，NF-4.1）。 */
  onAssistantTextDelta(delta: string): void;
  /** 解析出的工具调用（执行前）。 */
  onToolCall(name: string, args: unknown): void;
  /** 工具执行结果反馈。 */
  onToolResult(name: string, summary: string): void;
  /** 重试进度（v0.0.2，用户能看到正在重试 NF-4.1）。 */
  onRetry(info: RetryInfo): void;
  /** 系统提示 / 错误。 */
  onNotice(text: string): void;
}

export interface AgentDeps {
  llm: LlmClient;
  registry: ToolRegistry;
  /**
   * 执行层依赖包（v0.3.2：store → stores，领域无关薄接缝，实现计划 §4.3）。
   * 商品写走 stores.product（与 v0.3.1 字节等价）；未来订单写工具经 loadCurrent 自供 current。
   */
  stores: StoreBundle;
  log: OperationLog;
  ask: AskFn;
  ui: AgentUI;
  maxRounds: number;
  /** 会话存储（v0.0.4）：每轮结束追加落盘，使进程退出后可恢复（NF-2.2）。 */
  sessionStore: SessionStore;
  /** 上下文 token 预算 = 窗口 − 输出安全余量（v0.0.4，实现计划 §4.6）。 */
  budget: number;
  /** 至少保留的最近回合数（v0.0.4）。 */
  minKeepTurns: number;
  /** 字符折算系数（v0.0.4），透传给裁剪估算。 */
  charsPerToken: number;
  /**
   * 放行策略（v0.0.6，实现计划 §4.1）：可注入的纯裁决函数，循环只认接口、不认实现。
   * 切策略不改循环代码（NF-6.3）。
   */
  policy: Policy;
  /** 风险阈值（v0.0.6，经 config 注入；硬门数值可调、硬门本身不可关，NF-7.2）。 */
  thresholds: RiskThresholds;
  /** 拒绝累计（v0.0.6）：同一意图连续拒绝达阈值停派发、回退人工（不变量 4）。 */
  rejectStreak: RejectStreak;
  /**
   * 只读 trace 旁路（v0.1.0，实现计划 §4.4）：可选，不传 = NoopTraceSink（向后兼容 NF-7.3）。
   * 内核仅在关键检查点旁路 emit，emit 失败被吞、绝不影响控制流（不变量 3 / NF-1.3）。
   */
  trace?: TraceSink;
}

const SYSTEM_PROMPT = `You are an e-commerce operations assistant that helps the user query and modify the price and stock of a single product.
- You can only act on products through the provided tools. Never pretend you changed data directly.
- Changing price or stock are write operations; the system requires explicit user confirmation before executing them. This is the normal flow.
- If the user's instruction is missing required information (e.g. the new price, or which product), ask the user to clarify. Do not guess parameters.
- If a product does not exist or an operation fails, tell the user truthfully. Do not fabricate results.
- Reply in English, concise and clear.`;

export class Agent {
  private readonly deps: AgentDeps;
  /** 只读 trace 发射器（v0.1.0）：恒非空，关闭 = NoopTraceSink。失败通知接 ui.onNotice（fail-safe）。 */
  private readonly trace: TraceEmitter;

  constructor(deps: AgentDeps) {
    this.deps = deps;
    this.trace = new TraceEmitter(
      deps.trace ?? new NoopTraceSink(),
      (msg) => deps.ui.onNotice(msg),
    );
  }

  /** 创建一段新会话（仅 system；多轮共享一个 Session 实例）。 */
  createSession(): Session {
    return Session.create(SYSTEM_PROMPT);
  }

  /**
   * 从盘恢复的全量历史重建会话（v0.0.4）。
   * 以当前 SYSTEM_PROMPT 为准替换历史里的旧 system（防版本间 system 变更，实现计划 §4.4）。
   */
  restoreSession(messages: ChatCompletionMessageParam[]): Session {
    return Session.restore(SYSTEM_PROMPT, messages);
  }

  /**
   * 处理用户一条指令，跑 agent 循环直到 LLM 不再调用工具或触发兜底（NF-2.2）。
   * @param rawInstruction 本轮用户原始自然语言指令（用于日志）。
   * @param signal 取消信号（v0.0.5）：内核每轮重建并注入，在安全检查点查 aborted；
   *   不传 = 永不取消（向后兼容，NF-6.3）。中断绝不切开单次写（不变量 1）。
   */
  async runTurn(
    session: Session,
    rawInstruction: string,
    signal?: AbortSignal,
  ): Promise<LoopResult> {
    const { llm, registry, ui, maxRounds, budget, minKeepTurns, charsPerToken } =
      this.deps;
    session.addUser(rawInstruction);
    const tools = registry.toOpenAITools();

    // 旁路：本轮开始（指令脱敏摘要后入轨迹，凭证绝不入 trace，不变量 4）。
    this.trace.emit({
      type: 'turn_start',
      instructionDigest: digestInstruction(rawInstruction),
    });

    for (let round = 1; round <= maxRounds; round++) {
      // 检查点①：入轮——已取消则不再发起新一轮（NF-1.1）。
      if (signal?.aborted) return this.abortTurn(session);

      // 发往 LLM 的视图 = 按 token 预算裁剪全量历史（裁剪只改视图、不改 full，NF-1.1）。
      const { view, trimmed } = session.viewForLlm({
        budget,
        minKeepTurns,
        charsPerToken,
      });
      if (trimmed) {
        // 裁剪可见（NF-4.1）：仅首次触发或每轮提示均可，这里每轮裁剪都提示一次。
        ui.onNotice('Trimmed early history to fit the context budget.');
      }

      let retried = false;
      let response;
      try {
        response = await llm.chat(view, tools, {
          signal, // 透传 SDK 请求级取消（§4.2）
          onTextDelta: (d) => ui.onAssistantTextDelta(d), // 流式文字边到边
          onRetry: (info) => {
            retried = true; // 旁路标记本轮发生过重试（trace 用）
            ui.onRetry(info); // 重试进度可见（NF-4.1）
          },
        });
      } catch (err) {
        // 检查点②：LLM 请求抛错时消歧——用户取消 vs 普通失败（仿 claude-code claude.ts:2434）。
        // 真 aborted → aborted 语义；否则走既有错误分类（超时仍归 retryable，行为不变）。
        if (isAbortError(err) || signal?.aborted) {
          return this.abortTurn(session);
        }
        // LLM 请求最终失败（重试耗尽 / 不可重试）：分类给差异化提示后安全终止本轮。
        // 失败发生在 LLM 请求阶段，根本没走到工具执行（失败安全延续 NF-1.3）。
        const cls = classifyLlmError(err);
        ui.onNotice(`LLM request failed [${cls.kind}]: ${cls.message}`);
        // 即便本轮异常终止，已进 full 的本轮新增消息仍落盘（崩溃可恢复 NF-2.2）。
        await this.persistTurn(session);
        this.trace.emit({ type: 'turn_stop', stopReason: 'error' }); // 旁路
        return { stopReason: 'error', message: cls.message };
      }

      // 旁路：本轮一次 LLM 调用已返回（round + 裁剪/重试标记，无请求/响应原文，NF-1.5）。
      this.trace.emit({ type: 'llm_call', round, trimmed, retried });

      session.addAssistant(response.raw);

      if (response.text) {
        ui.onAssistantText(response.text);
      }

      // 停止条件：LLM 不再调用工具 → 正常终止。
      if (response.toolCalls.length === 0) {
        await this.persistTurn(session);
        this.trace.emit({ type: 'turn_stop', stopReason: 'completed' }); // 旁路
        return { stopReason: 'completed' };
      }

      // ── 一轮内分派（v0.0.3 主角）：准备 → 分区 → 读并行 / 写串行 → 保序回写 ──
      await this.dispatchTurn(response.toolCalls, session, rawInstruction, signal);

      // 检查点③：分派后——命中则停止派发后续轮、收尾（NF-1.1）。
      if (signal?.aborted) return this.abortTurn(session);
    }

    // 超过最大轮数兜底（NF-2.2）。
    ui.onNotice(
      `Reached the maximum number of loop rounds (${maxRounds}); stopped safely to prevent an abnormal loop.`,
    );
    await this.persistTurn(session);
    this.trace.emit({ type: 'turn_stop', stopReason: 'max_rounds' }); // 旁路
    return { stopReason: 'max_rounds' };
  }

  /**
   * 中断收尾（v0.0.5，实现计划 §4.1）：本轮已进 full 的消息照常落盘（NF-2.1 一致状态），
   * 给明确英文提示（不变量 4）。被取消的写已在分派阶段记 cancelled、已落地的写记 executed，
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
   * 落盘本轮新增消息（每轮结束 / 异常终止时调用，append-only，NF-2.2）。
   * 落盘失败安全（NF-1.4）：发提示但不中断、不触发任何写重放——落盘是会话状态层的副作用。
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
   * 一轮内分派（实现计划 §4.1）：准备 → 分区 → 读并行 / 写串行批确认 → 保序回写。
   * 仿 claude-code「prepare 串行 → 按属性分区 → 读并发 / 写串行」与 openclaw
   * 「准备阶段串行、执行阶段并发、结果按原始顺序回写」。
   */
  private async dispatchTurn(
    toolCalls: ToolCall[],
    session: Session,
    rawInstruction: string,
    signal?: AbortSignal,
  ): Promise<void> {
    // ── 1) 准备：逐个解析 + 校验，决定 kind 或产出即时错误（不执行任何工具）。
    //    准备阶段串行、廉价、无副作用；非法项（未知工具 / 坏 JSON / 校验失败）直接落为
    //    错误结果，不进入读 / 写批（NF-1.4：异常默认不执行任何写）。
    const prepared: PreparedCall[] = [];
    for (const call of toolCalls) {
      prepared.push(await this.prepareCall(call));
    }

    // 旁路：每个可执行项发一条 tool_dispatch（工具名 + 读写分类，无参数原文，NF-1.5）。
    for (const p of prepared) {
      if (p.ok) {
        this.trace.emit({
          type: 'tool_dispatch',
          toolName: p.tool.name,
          kind: p.tool.kind,
        });
      }
    }

    // ── 2) 分区：按 tool.kind 归类，不依赖 LLM 返回顺序（需求 §2.2）。
    const reads = prepared.filter(
      (p): p is Extract<PreparedCall, { ok: true }> =>
        p.ok && p.tool.kind === 'read',
    );
    const writes = prepared.filter(
      (p): p is Extract<PreparedCall, { ok: true }> =>
        p.ok && p.tool.kind === 'write',
    );

    // results 是单一收口：成功 / 失败 / 取消 / 即时错误都写进同一个 Map。
    const results = new Map<string, string>();
    for (const p of prepared) {
      if (!p.ok) results.set(p.id, p.error); // 即时错误先入
    }

    // 检查点④：读批发起前——命中则剩余可执行项记 cancelled（零副作用，NF-1.2），
    // 不发起读、不进写批。配对天然成立：每个 toolCall 都会有结果。
    if (signal?.aborted) {
      for (const p of prepared) {
        if (p.ok && !results.has(p.id)) {
          results.set(
            p.id,
            'The operation was interrupted before execution; no changes were made.',
          );
        }
      }
      this.writeBackResults(toolCalls, session, results);
      return;
    }

    // ── 3a) 只读并行：executeRead 是 total 函数（内部 try/catch，永不 throw），
    //        故 Promise.all 不会因单项失败整体 reject——失败隔离（NF-2.2）。
    //        本版不设并发上限（Mock 无压力、只读无副作用）；接真实平台时按需加 limit。
    await Promise.all(
      reads.map(async (r) => {
        results.set(r.id, await this.executeRead(r.tool, r.args));
      }),
    );

    // ── 3b) 写串行 + 批量确认：绝不并行写（NF-1.2 / NF-5.2）。逐项落地前查 signal（不变量 1）。
    await this.executeWriteBatch(writes, rawInstruction, results, signal);

    // ── 4) 按 LLM 原始顺序保序回写（不串号、不丢项，NF-2.1）。
    this.writeBackResults(toolCalls, session, results);
  }

  /** 按 LLM 原始顺序回写每个 toolCall 的结果（每项必有结果，含 cancelled 文本，NF-2.1）。 */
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
   * 准备段（实现计划 §4.2）：解析 + 校验，产出可执行的 PreparedCall 或即时错误。
   * 不执行任何工具——让分区能在执行前拿到 kind（NF-1.4 失败安全在此天然成立）。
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

    ui.onToolCall(call.name, parsed.data); // 解析出的工具调用对用户可见（NF-4.1）
    return { ok: true, id: call.id, tool, args: parsed.data };
  }

  /** read 工具：直接执行，不记日志、不确认。total 函数，永不外抛（Promise.all 安全前提）。 */
  private async executeRead(tool: Tool<any>, args: any): Promise<string> {
    const { stores, ui } = this.deps;
    try {
      const result = await tool.handler(args, stores);
      const text = JSON.stringify(result);
      ui.onToolResult(tool.name, text);
      return text;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ui.onToolResult(tool.name, `Failed: ${msg}`);
      return `Error: ${msg}`;
    }
  }

  /**
   * 写批编排（实现计划 §4.3 + v0.0.6 §4.4）—— 写严格串行，绝不并行（NF-1.2 / NF-5.2）。
   * 先实时查 store 构造每项预览（当前值取 store，不取 LLM 值，避免幻觉污染——沿用 v0.0.1），
   * 再对每项跑 gateDecision（定级 → 硬门 → 策略 → 后置改写），按四态 decision 选确认强度；
   * 拒绝累计 +1 / 清零 / 达阈值停派发该意图（不变量 4）。批量整体强度取批内最高 effectiveRisk。
   * 裁决插在「确认之前」：不触碰中断检查点⑤、不改 performWrite、不改既有确认原语对外语义
   * （不变量 6~8）。
   */
  private async executeWriteBatch(
    writes: Array<Extract<PreparedCall, { ok: true }>>,
    rawInstruction: string,
    results: Map<string, string>,
    signal?: AbortSignal,
  ): Promise<void> {
    if (writes.length === 0) return;

    const { ask, policy, thresholds, rejectStreak, ui } = this.deps;

    // 实时查当前值：商品不存在的项预览阶段即标记，落地阶段直接失败（不并入需确认集，NF-1.4）。
    // v0.3.2 领域无关薄接缝（实现计划 §4.3）：唯一的控制流改动 = current 来源三分 + ?? 兜底。
    const items = await Promise.all(
      writes.map(async (w) => {
        if (w.tool.loadCurrent) {
          // 自供 current（订单）：current 可能为 undefined（fail-closed 偏严），仍进 valid → 裁决门。
          return {
            w,
            current: (await w.tool.loadCurrent(w.args, this.deps.stores)) as
              | Product
              | undefined,
            hasOwnCurrent: true,
          };
        }
        // ★ 商品默认分支（与 v0.3.1 字节等价，仅 store→stores.product）：null → invalid「商品不存在」。
        return {
          w,
          current: await this.deps.stores.product.get(w.args.productId as string),
          hasOwnCurrent: false,
        };
      }),
    );
    // 用 hasOwnCurrent 标志（非 current 真值）分区：订单 current=undefined 仍 valid → 进裁决门 fail-closed；
    // 商品 current=null 才 invalid →「商品不存在」（旧语义，不变量 3）。
    const valid = items.filter((it) => it.hasOwnCurrent || it.current); // 可预览可确认
    const invalid = items.filter((it) => !it.hasOwnCurrent && !it.current); // 商品不存在 → 直接 failed

    // 不存在项：零变更、记 failed、回写错误（与 v0.0.1 单写一致，失败隔离 NF-1.3）。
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
      // 预览：工具自供 → 用之；缺省（商品写）→ 既有 buildPreview（与 v0.3.1 字节等价）。
      const basePreview =
        it.w.tool.buildPreview?.(it.w.args, it.current) ??
        buildPreview(it.w.tool.name, it.w.args, it.current!);
      return {
        ...it,
        gate,
        // 预览带风险标注（NF-4.1）；硬门命中追加 manual-required 说明。
        preview: decoratePreviewWithRisk(basePreview, gate.effectiveRisk, gate.sensitive),
      };
    });

    // 批量整体强度 = 批内最高 effectiveRisk（宁严勿松，spec §2.0）。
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
      // 整批零变更，逐项记 cancelled + 拒绝累计 +1（NF-1.1 判据 / 不变量 4）。
      for (const g of gated) {
        // v0.3.2：targetId 泛化为 productId ?? orderId（商品字节不变，订单批量各自独立计入拒绝累计）。
        const targetId = (g.w.args.productId ?? g.w.args.orderId) as string;
        const key = intentKey(rawInstruction, g.w.tool.name, targetId);
        rejectStreak.bump(key);
        results.set(g.w.id, await this.recordCancelled(g.w, g.current!, rawInstruction, g.gate));
        this.emitGateDecision(g.w.tool.name, g.gate, false); // 旁路：放行结果已定后
      }
      return;
    }

    // approve all / review each：写严格串行逐个落地，每项独立裁决、独立留痕（NF-1.3 / NF-4.2）。
    for (const g of gated) {
      // v0.3.2：targetId 泛化为 productId ?? orderId（商品字节不变，订单批量各自独立计入拒绝累计）。
      const targetId = (g.w.args.productId ?? g.w.args.orderId) as string;
      const key = intentKey(rawInstruction, g.w.tool.name, targetId);

      // 检查点⑤：单项写落地之前查 signal.aborted（绝不切开 performWrite 内的 store 调用，
      // 不变量 1 / NF-1.1）。被取消的剩余项记 cancelled（零副作用）。中断优先于拒绝累计。
      if (signal?.aborted) {
        results.set(g.w.id, await this.recordCancelled(g.w, g.current!, rawInstruction, g.gate));
        this.emitGateDecision(g.w.tool.name, g.gate, false); // 旁路
        continue;
      }

      // ★ 拒绝累计回退（不变量 4）：该意图已达阈值 → 停派发、回退人工、不自动执行。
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
      //   观测读的是「已发生的放行结果」，与「是否放行」无因果（绝不 fail-open，不变量 3）。
      this.emitGateDecision(g.w.tool.name, g.gate, confirmed);
    }
  }

  /**
   * 旁路 emit 一条 gate_decision（v0.1.0，实现计划 §4.4）。在放行结果已定之后调用，
   * emit 与「写是否放行」之间无数据依赖（不变量 3 / NF-1.3）。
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
   * 按四态 decision 选确认强度（v0.0.6，实现计划 §4.4）。复用既有确认执行器，不替换（不变量 6）。
   * - auto_approve：免确认（仅未命中硬门的低风险，后置兜底已保证不覆盖硬门项）。
   * - confirm：单次 y/N（批量 approve_all 已在批层满足该强度，故不再追问）。
   * - double_confirm：二次确认；任一道未过即未确认（强度未满足 → 零变更，验收 7）。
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
   * 落地单个写操作 + 记 executed 日志（实现计划 §4.3，从 v0.0.2 executeWrite 抽出）。
   * 仅在「该项已被确认」分支被调用——写工具 handler 唯一执行通路（不变量 1）。
   * current 是确认前实时查得的 store 当前值，作日志 before。
   */
  private async performWrite(
    prepared: Extract<PreparedCall, { ok: true }>,
    current: Product,
    rawInstruction: string,
    gate?: GateResult,
  ): Promise<string> {
    const { stores, ui, log } = this.deps;
    const { tool, args } = prepared;
    try {
      const updated = (await tool.handler(args, stores)) as Product;
      const text = `Executed: ${JSON.stringify(updated)}`;
      ui.onToolResult(tool.name, text);
      await log.append({
        timestamp: new Date().toISOString(),
        rawInstruction,
        toolCall: { name: tool.name, args },
        before: tool.buildSnapshot?.(current) ?? snapshot(current),
        after: tool.buildSnapshot?.(updated) ?? snapshot(updated),
        status: 'executed',
        ...(gate ? { risk: gate.effectiveRisk, decision: gate.decision } : {}),
      });
      return text;
    } catch (err) {
      // ★ v0.1.2 新增增量分支：超时 / 网络断 → unknown（不变量 3 / NF-1.4）。
      //   绝不当 executed（before/after 会错）、绝不当 failed（用户会重下指令造成重复改）。
      //   确认前段一行未改——改的只有「写完之后 catch 怎么记账」。
      if (err instanceof UnknownWriteError) {
        ui.onToolResult(
          tool.name,
          'Write may or may not have taken effect (timeout). Verify on the platform.',
        );
        await log.append({
          timestamp: new Date().toISOString(),
          rawInstruction,
          toolCall: { name: tool.name, args },
          // ★ v0.5.1 null 安全微修：current 对无 loadCurrent 自供值的工具（如 create）可为 undefined，
          //   与 executed 分支（loop.ts:606）同源改走 buildSnapshot 钩子兜底（不变量 6）。
          before: tool.buildSnapshot?.(current) ?? snapshot(current), // 写前真实平台值（NF-1.6）
          // after=目标值但标「未确认生效」，供用户事后人工核对 / v0.2.0 对账。
          after: { ...targetSnapshot(tool.name, args, current), unconfirmed: true },
          status: 'unknown',
          error: err.message,
          ...(gate ? { risk: gate.effectiveRisk, decision: gate.decision } : {}),
        });
        // 回给循环 / LLM 的文本明确「未知」，绝不报「已改好」（不变量 3，LLM 不据此继续编排）。
        return 'The write may or may not have taken effect (unknown). Please verify on the platform before retrying.';
      }
      // 既有 failed 分支：业务拒绝 / 鉴权 / 参数 / 商品不存在 —— 原样不动。
      const msg = err instanceof Error ? err.message : String(err);
      ui.onToolResult(tool.name, `Failed: ${msg}`);
      await log.append({
        timestamp: new Date().toISOString(),
        rawInstruction,
        toolCall: { name: tool.name, args },
        // ★ v0.5.1 null 安全微修：同上，failed 分支 before/after 都改走 buildSnapshot 钩子兜底。
        before: tool.buildSnapshot?.(current) ?? snapshot(current),
        after: tool.buildSnapshot?.(current) ?? snapshot(current),
        status: 'failed',
        error: msg,
        ...(gate ? { risk: gate.effectiveRisk, decision: gate.decision } : {}),
      });
      return `Error: ${msg}`;
    }
  }

  /** 取消单个写操作：零副作用（NF-1.3），仍记 cancelled 日志（NF-4.2）。 */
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

  /** 商品不存在的写操作：零变更、记 failed 日志（实现计划 §4.3，与 v0.0.1 单写一致）。 */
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

function snapshot(p: Product): { price: number; stock: number } {
  return { price: p.price, stock: p.stock };
}

/**
 * unknown 态 after 的目标值快照（v0.1.2，§4.4）：由写工具 + 参数推出「本想改成什么」。
 * 与 buildPreview 的目标值计算同源——price 取 newPrice、stock 按 mode 算绝对 / 相对，
 * 其余字段沿用 current（未改的维度不变）。供 unknown 留痕「after=目标值 + unconfirmed」。
 */
function targetSnapshot(
  toolName: string,
  args: any,
  current: Product,
): Record<string, unknown> {
  // ★ v0.5.1 null 安全微修：无 current 可依附的工具（如 create，loadCurrent 恒供 undefined）
  //   不猜字段，用可区分的 pending 标记（呼应 buildSnapshot 的 {entity:'none'} 范式，NF-1.2 同构）。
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
    action: toolName,
    productId: current.id,
    productTitle: current.title,
    field: 'Value',
    currentValue: JSON.stringify(snapshot(current)),
    targetValue: JSON.stringify(args),
  };
}
