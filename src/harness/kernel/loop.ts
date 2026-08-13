import { randomUUID } from 'node:crypto';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { LlmClient } from '../../runtime/llm/types.js';
import type { Session } from '../session/session.js';
import type { SessionStore } from '../session/sessionStore.js';
import type {
  Channel,
} from '../channel/channel.js';
import type { Perception } from '../perception/perception.js';
import type { OperationLog } from '../../runtime/logging/operationLog.js';
import type { Gate } from '../gate/gate.js';
import { isAbortError } from '../../runtime/interrupt.js';
import { PAGE_CAPABILITY_REGISTRY } from './tools.js';
import { CapabilityManager } from '../memory/capability/manager.js';
import { CapabilityRuntime } from '../memory/capability/runtime.js';
import { debugLog } from '../../runtime/logging/debug.js';
import type { MemoryPort } from '../memory/port.js';
import { EvidenceLifecycle } from './evidenceLifecycle.js';
import { KnowledgeToolExecutor } from './knowledgeExecution.js';
import { BrowserExecutor } from './browserExecution.js';
import { CapabilityExecutor } from './capabilityExecution.js';
import { ToolDispatcher, type Trajectory } from './toolDispatch.js';
import { OperationRecorder } from './operationRecorder.js';
import { RoundContext } from './roundContext.js';

/**
 * Agent 主循环：观察 → 决策 → 执行 → 再观察 → 判断。
 *
 * Kernel 只负责编排多轮交互、传播中断、持久化回合，并在同一入口控制上下文预算。
 * 它不判断浏览器命令能否执行；分类和准入必须只有 Channel/Gate 这一处决策源，
 * 否则两套规则会随演进产生漂移。
 */

export type StopReason = 'done' | 'blocked' | 'max_rounds' | 'aborted' | 'error';

export interface TurnResult {
  stopReason: StopReason;
  /** 返回给用户的总结；回合被提前终止时可能缺失。 */
  summary?: string;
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
  log: OperationLog;
  ui: KernelUI;
  maxRounds: number;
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

  constructor(private readonly deps: KernelDeps) {
    this.capabilityRuntime = new CapabilityRuntime(deps.channel);
    this.capabilityManager = new CapabilityManager({
      runtime: this.capabilityRuntime,
      currentUrl: (signal) => deps.perception.currentUrl(signal),
      registry: PAGE_CAPABILITY_REGISTRY,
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
  }

  async runTurn(
    session: Session,
    instruction: string,
    signal?: AbortSignal,
    templateContext?: { name: string; data: string },
  ): Promise<TurnResult> {
    // 用户提交后立即写入会话，再做模板或知识加载。这样即使准备阶段收到 Ctrl+C，
    // 已提交的指令也不会从下一轮历史中消失。
    session.addUser(instruction);

    let round = 0;
    const runId = randomUUID();
    const evidence = new EvidenceLifecycle(this.deps.memory);
    const knowledgeTools = new KnowledgeToolExecutor({
      memory: this.deps.memory,
      ui: this.deps.ui,
      recordTiming: debugRuntimeTiming,
    });
    const browser = this.browserExecutor;
    // trajectory 保存语义目的而非 argv；`fill @e3 5499` 中的临时 ref 对后续会话无用。
    const trajectory: Trajectory = { steps: [], writes: 0, knowledgeUsed: [] };
    const roundContext = new RoundContext({
      memory: this.deps.memory,
      capabilityManager: this.capabilityManager,
      ui: this.deps.ui,
      budget: this.deps.budget,
      minKeepTurns: this.deps.minKeepTurns,
      charsPerToken: this.deps.charsPerToken,
    });
    const template = await roundContext.resolveTemplate(templateContext, signal);
    if (!template.ok) {
      this.deps.ui.onNotice(template.reason, 'warning');
      return { stopReason: 'blocked', rounds: 0 };
    }
    const dispatcher = new ToolDispatcher({
      capabilityManager: this.capabilityManager,
      capabilityExecutor: this.capabilityExecutor,
      browser,
      knowledge: knowledgeTools,
      evidence,
      captureRouteArrival: Boolean(this.deps.memory?.offerRoute),
      ui: this.deps.ui,
      record: (parsed, outcome, rawInstruction, knowledgeUsed) => (
        this.operationRecorder.record(parsed, outcome, rawInstruction, knowledgeUsed)
      ),
    });

    try {
      while (round < this.deps.maxRounds) {
        if (signal?.aborted) return this.stop(session, 'aborted', round);
        round++;

        const prepared = await roundContext.prepare(
          session,
          instruction,
          round,
          template.text,
          evidence,
          signal,
        );
        if (!prepared.ok) {
          return this.stop(session, 'blocked', round, prepared.message);
        }
        const { disclosure, packed } = prepared;

        const agentStarted = Date.now();
        const agentRetriesBefore = llmRetryCount(this.deps.llm);
        const response = await this.deps.llm.chat(packed.messages, packed.tools, {
          ...(signal ? { signal } : {}),
          onTextDelta: (d) => this.deps.ui.onTextDelta(d),
        });
        debugRuntimeTiming({
          turnRunId: runId,
          stage: 'main_agent',
          round,
          durationMs: Date.now() - agentStarted,
          status: 'ok',
          providerRetries: llmRetryCount(this.deps.llm) - agentRetriesBefore,
        });
        evidence.recordUsed(
          response.text,
          response.toolCalls.map((call) => call.rawArguments),
        );
        // 先保存包含 tool_calls 的 assistant message；dispatcher 随后追加的每个 tool result
        // 才有合法且顺序一致的配对对象。
        session.addAssistant(response.raw);

        // 无工具调用表示模型已用正文作答，应直接结束而不是强迫它再调用 finish。
        // 该路径与显式 finish 都属于成功出口，二者都必须触发 route offer。
        if (response.toolCalls.length === 0) {
          const summary = response.text ?? undefined;
          await this.maybeOfferRoute(trajectory, instruction, summary, signal);
          return this.stop(session, 'done', round, summary);
        }

        const dispatched = await dispatcher.dispatch(
          response.toolCalls,
          disclosure.active,
          session,
          trajectory,
          instruction,
          runId,
          round,
          signal,
        );
        if (dispatched.kind === 'stop') {
          if (dispatched.outcome === 'done') {
            await this.maybeOfferRoute(
              trajectory,
              instruction,
              dispatched.summary,
              signal,
            );
          }
          return this.stop(
            session,
            dispatched.outcome,
            round,
            dispatched.summary,
          );
        }
      }
      return this.stop(session, 'max_rounds', round);
    } catch (error) {
      if (isAbortError(error)) {
        // abort 可能发生在副作用发出后、tool result 返回前；补齐 unknown 结果既保持协议合法，
        // 也迫使下一轮先检查当前页面，而不是把取消误当成未执行。
        session.completePendingToolCalls(
          'This tool call was cancelled. Its effect is unknown; inspect the current page before doing anything else.',
        );
        return this.stop(session, 'aborted', round);
      }
      // 未处理异常同样不能留下悬空 tool_calls，否则下一轮会在到达模型前被协议拒绝。
      session.completePendingToolCalls(
        'This tool call did not complete because this turn stopped unexpectedly. Inspect the current page before deciding what to do next.',
      );
      this.deps.ui.onNotice(
        `This turn stopped on an error: ${error instanceof Error ? error.message : String(error)}`,
        'error',
      );
      return this.stop(session, 'error', round);
    }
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

  /** 尝试以 append-only 方式保存本轮新增消息；保存失败只通知 UI，不改写本轮结果。 */
  private async stop(
    session: Session,
    stopReason: StopReason,
    rounds: number,
    summary?: string,
  ): Promise<TurnResult> {
    const pending = session.pendingAppend();
    if (pending.length > 0) {
      try {
        await this.deps.sessionStore.append(pending);
      } catch {
        this.deps.ui.onNotice('This turn could not be saved to the session file.', 'info');
      }
    }
    return { stopReason, rounds, ...(summary ? { summary } : {}) };
  }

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

export type { ChatCompletionMessageParam };
