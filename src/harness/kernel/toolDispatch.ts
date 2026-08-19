import type { ToolCall } from '../../runtime/llm/types.js';
import type { ChannelOutcome, VerifiedChannelOutcome } from '../channel/channel.js';
import { classify } from '../channel/verbs.js';
import { renderVerdict } from '../gate/judge.js';
import type {
  PreparedWriteAction,
  WriteRecoveryIntent,
} from '../gate/gate.js';
import type { ApprovalReference } from '../gate/credential.js';
import {
  capabilityForTool,
  type ActiveCapabilitySet,
  type CapabilityManager,
} from '../memory/capability/manager.js';
import type { EvidencePack } from '../memory/retrieval/evidencePack.js';
import type {
  CommitActionResult,
  DurableAction,
  DurableTrajectory,
  RunCapabilityBinding,
} from '../session/sessionStore.js';
import {
  BrowserExecutor,
  renderResult,
  type BrowserCommandResult,
} from './browserExecution.js';
import type { CapabilityExecutor } from './capabilityExecution.js';
import type { EvidenceLifecycle } from './evidenceLifecycle.js';
import type { KnowledgeToolExecutor } from './knowledgeExecution.js';
import {
  BROWSER_BATCH_TOOL_NAME,
  BROWSER_CHOOSE_TOOL_NAME,
  BROWSER_TOOL_NAME,
  FINISH_TOOL_NAME,
  KNOWLEDGE_TOOL_NAME,
  RETRIEVE_EVIDENCE_TOOL_NAME,
} from './tools.js';
import {
  parseBrowserBatchCall,
  parseBrowserCall,
  parseBrowserChooseCall,
  parseFinish,
  parseKnowledgeCall,
  parseRetrieveEvidenceCall,
} from './toolProtocol.js';
import { renderScrollEffect } from '../perception/scrollEffect.js';

export type Trajectory = DurableTrajectory;

export type ToolCheckpointResult = {
  content: string;
  evidencePack?: EvidencePack;
  synthetic?: boolean;
  stop?: { outcome: 'done' | 'blocked'; summary: string };
  action?: CommitActionResult;
};

type ToolLifecycle = {
  started(call: ToolCall, round: number): Promise<void>;
  actionPrepared(
    call: ToolCall,
    round: number,
    intent: WriteRecoveryIntent,
  ): Promise<PreparedWriteAction>;
  actionAuthorized(actionId: string, requestId: string): Promise<ApprovalReference>;
  actionDispatching(actionId: string): Promise<void>;
  completionPrepared(
    call: ToolCall,
    round: number,
    terminal: { outcome: 'done' | 'blocked'; summary: string },
  ): Promise<void>;
  completed(call: ToolCall, round: number, result: ToolCheckpointResult): Promise<void>;
};

type RecordOperation = (
  parsed: { command: string[]; purpose: string },
  outcome: ChannelOutcome | VerifiedChannelOutcome,
  instruction: string,
  knowledgeUsed: readonly string[],
  action?: { runId: string; actionId: string },
) => Promise<boolean>;

interface ToolDispatchUI {
  onNotice(message: string, kind?: 'warning' | 'error' | 'info'): void;
}

interface ToolDispatcherDeps {
  capabilityManager: CapabilityManager;
  capabilityExecutor: CapabilityExecutor;
  browser: BrowserExecutor;
  knowledge: KnowledgeToolExecutor;
  evidence: EvidenceLifecycle;
  captureRouteArrival: boolean;
  ui: ToolDispatchUI;
  record: RecordOperation;
  lifecycle: ToolLifecycle;
}

export type DispatchResult =
  | { kind: 'continue' }
  | { kind: 'completion_pending' }
  | { kind: 'stop'; outcome: 'done' | 'blocked'; summary: string };

/**
 * 按 assistant message 中的顺序分发 tool_calls，并在结果进入 Session 前提交 durable checkpoint。
 * 只有整组均为非 scroll 读取时才并发；写入、Capability、Memory 和 finish 保持顺序执行，
 * 以维持页面状态、审计记录和 OpenAI tool call/result 配对协议的一致性。
 */
export class ToolDispatcher {
  constructor(private readonly deps: ToolDispatcherDeps) {}

  /**
   * 分发一轮 tool_calls，并累计可用于 route 学习的语义轨迹。
 * 参数错误和未知工具也写成 tool result 交回模型；finish 会立即终止其后的分发。
   */
  async dispatch(
    calls: readonly ToolCall[],
    capabilities: ActiveCapabilitySet,
    trajectory: Trajectory,
    instruction: string,
    runId: string,
    round: number,
    signal?: AbortSignal,
  ): Promise<DispatchResult> {
    const parallelReads = await this.deps.browser.executeParallelReads(
      calls,
      runId,
      round,
      {
        started: (call) => this.deps.lifecycle.started(call, round),
        completed: async ({ call, command, purpose, outcome }) => {
          this.deps.capabilityManager.observe(command, outcome);
          await this.deps.record(
            { command, purpose },
            outcome,
            instruction,
            trajectory.knowledgeUsed,
          );
          await this.deps.lifecycle.completed(call, round, {
            content: outcome.kind === 'refused'
              ? outcome.message
              : renderResult(outcome.result),
          });
        },
      },
      signal,
    );
    if (parallelReads) {
      return { kind: 'continue' };
    }

    for (const call of calls) {
      await this.deps.lifecycle.started(call, round);
      const capability = await this.deps.capabilityExecutor.execute(call, capabilities, signal);
      if (capability.kind === 'rejected') {
        await this.complete(call, round, { content: capability.content });
        continue;
      }
      if (capability.kind === 'executed') {
        trajectory.steps.push(capability.purpose);
        trajectory.writes += capability.writes;
        await this.deps.record(
          { command: capability.command, purpose: capability.purpose },
          capability.outcome,
          instruction,
          trajectory.knowledgeUsed,
        );
        await this.complete(call, round, { content: capability.content });
        continue;
      }

      if (call.name === FINISH_TOOL_NAME) {
        const { outcome, summary } = parseFinish(call.rawArguments);
        await this.deps.lifecycle.completionPrepared(call, round, { outcome, summary });
        return { kind: 'completion_pending' };
      }

      if (call.name === KNOWLEDGE_TOOL_NAME) {
        const name = parseKnowledgeCall(call.rawArguments);
        if (!name) {
          await this.complete(call, round, {
            content: 'Pass the exact document name supplied by the user or template as {"name": "..."}.',
          });
          continue;
        }
        const result = await this.deps.knowledge.load(name);
        addKnowledgeUsed(trajectory, result.knowledgeNames);
        await this.complete(call, round, { content: result.content });
        continue;
      }

      if (call.name === RETRIEVE_EVIDENCE_TOOL_NAME) {
        const query = parseRetrieveEvidenceCall(call.rawArguments);
        if (!query) {
          await this.complete(call, round, {
            content: 'Pass the evidence need as {"query": "..."}.',
          });
          continue;
        }
        const result = await this.deps.knowledge.retrieve(
          query,
          instruction,
          runId,
          round,
          signal,
        );
        addKnowledgeUsed(trajectory, result.knowledgeNames);
        if (result.pack) this.deps.evidence.register(call.id, result.pack);
        await this.complete(call, round, {
          content: result.content,
          ...(result.pack ? { evidencePack: result.pack } : {}),
        });
        continue;
      }

      if (call.name === BROWSER_BATCH_TOOL_NAME) {
        const parsed = parseBrowserBatchCall(call.rawArguments);
        if (!parsed.ok) {
          await this.complete(call, round, { content: parsed.message });
          continue;
        }
        const executed = await this.deps.browser.executeBatch(
          parsed.commands,
          parsed.purpose,
          this.deps.captureRouteArrival,
          signal,
        );
        trajectory.steps.push(executed.purpose);
        trajectory.writes += executed.writes;
        applyArrival(trajectory, executed.arrival);
        if (executed.writes > 0) this.deps.capabilityManager.invalidate();
        for (let index = 0; index < executed.outcomes.length; index++) {
          const command = parsed.commands[index];
          const outcome = executed.outcomes[index];
          if (!command || !outcome) continue;
          await this.deps.record(
            { command: [...command], purpose: executed.purpose },
            outcome,
            instruction,
            trajectory.knowledgeUsed,
          );
        }
        await this.complete(call, round, { content: executed.content });
        continue;
      }

      if (call.name === BROWSER_CHOOSE_TOOL_NAME) {
        const parsed = parseBrowserChooseCall(call.rawArguments);
        if (!parsed.ok) {
          await this.complete(call, round, { content: parsed.message });
          continue;
        }
        const executed = await this.deps.browser.executeChoose(
          parsed.spec,
          parsed.purpose,
          this.deps.captureRouteArrival,
          signal,
        );
        trajectory.steps.push(executed.purpose);
        trajectory.writes += executed.writes;
        applyArrival(trajectory, executed.arrival);
        if (executed.writes > 0) this.deps.capabilityManager.invalidate();
        await this.deps.record(
          { command: executed.command, purpose: executed.purpose },
          executed.outcome,
          instruction,
          trajectory.knowledgeUsed,
        );
        await this.complete(call, round, { content: executed.content });
        continue;
      }

      if (call.name !== BROWSER_TOOL_NAME) {
        await this.complete(call, round, {
          content: `There is no tool named "${call.name}". Use "${BROWSER_TOOL_NAME}", `
            + `"${BROWSER_BATCH_TOOL_NAME}", "${BROWSER_CHOOSE_TOOL_NAME}", `
            + `"${KNOWLEDGE_TOOL_NAME}", "${RETRIEVE_EVIDENCE_TOOL_NAME}", or "${FINISH_TOOL_NAME}".`,
        });
        continue;
      }

      const parsed = parseBrowserCall(call.rawArguments);
      if (!parsed.ok) {
        await this.complete(call, round, { content: parsed.message });
        continue;
      }
      trajectory.steps.push(parsed.purpose);
      let preparedAction: PreparedWriteAction | undefined;
      const executed = await this.deps.browser.execute(
        parsed.command,
        parsed.purpose,
        this.deps.captureRouteArrival,
        runId,
        round,
        signal,
        {
          intentPrepared: async (intent) => {
            preparedAction = await this.deps.lifecycle.actionPrepared(call, round, intent);
            return preparedAction;
          },
          approvalGranted: async () => {
            if (!preparedAction?.requestId) {
              throw new Error('A human-approved browser write has no durable approval request.');
            }
            return this.deps.lifecycle.actionAuthorized(
              preparedAction.actionId,
              preparedAction.requestId,
            );
          },
          dispatchStarted: async () => {
            if (!preparedAction) {
              throw new Error('A browser write entered dispatch without a durable action.');
            }
            await this.deps.lifecycle.actionDispatching(preparedAction.actionId);
          },
        },
      );
      const stop = await this.completeBrowserCommand({
        call,
        round,
        command: parsed.command,
        purpose: parsed.purpose,
        executed,
        trajectory,
        instruction,
        runId,
        ...(preparedAction ? { actionId: preparedAction.actionId } : {}),
      });
      if (stop) return stop;
    }
    return { kind: 'continue' };
  }

  /** 恢复已授权、未 dispatch 的浏览器 Action；不会增加逻辑 tool attempt。 */
  async resumeAuthorizedBrowserAction(
    call: ToolCall,
    action: DurableAction,
    trajectory: Trajectory,
    instruction: string,
    runId: string,
    round: number,
    signal?: AbortSignal,
  ): Promise<DispatchResult> {
    const parsed = parseBrowserCall(call.rawArguments);
    if (!parsed.ok) {
      await this.complete(call, round, {
        content: parsed.message,
        synthetic: true,
        action: {
          actionId: action.id,
          status: 'cancelled',
          auditRecorded: false,
          summary: 'The authorized write payload could not be reconstructed.',
        },
      });
      return { kind: 'continue' };
    }

    trajectory.steps.push(parsed.purpose);
    const executed = await this.deps.browser.executeAuthorized(
      action,
      parsed.command,
      parsed.purpose,
      this.deps.captureRouteArrival,
      runId,
      round,
      signal,
      {
        dispatchStarted: () => this.deps.lifecycle.actionDispatching(action.id),
      },
    );
    const stop = await this.completeBrowserCommand({
      call,
      round,
      command: executed.command,
      purpose: parsed.purpose,
      executed,
      trajectory,
      instruction,
      runId,
      actionId: action.id,
    });
    return stop ?? { kind: 'continue' };
  }

  /** 统一普通执行和 authorized 恢复的审计、Action 收敛与工具结果提交。 */
  private async completeBrowserCommand(input: {
    call: ToolCall;
    round: number;
    command: string[];
    purpose: string;
    executed: BrowserCommandResult;
    trajectory: Trajectory;
    instruction: string;
    runId: string;
    actionId?: string;
  }): Promise<Extract<DispatchResult, { kind: 'stop' }> | undefined> {
    input.trajectory.writes += input.executed.writes;
    applyArrival(input.trajectory, input.executed.arrival);
    this.deps.capabilityManager.observe(input.command, input.executed.outcome);
    const verdict = verificationOf(input.executed.outcome);
    const auditRecorded = await this.deps.record(
      { command: input.command, purpose: input.purpose },
      input.executed.outcome,
      input.instruction,
      input.trajectory.knowledgeUsed,
      input.actionId ? { runId: input.runId, actionId: input.actionId } : undefined,
    );
    const action = input.actionId
      ? actionResult(input.actionId, input.executed.outcome, verdict, auditRecorded)
      : undefined;
    await this.complete(input.call, input.round, {
      content: action?.status === 'recovery_required'
        ? action.summary
        : input.executed.outcome.kind === 'refused'
          ? input.executed.outcome.message
          : [
              renderResult(input.executed.outcome.result),
              verdict ? renderVerdict(verdict) : '',
              input.executed.scrollEffect
                ? renderScrollEffect(input.executed.scrollEffect)
                : '',
            ].filter(Boolean).join('\n\n'),
      ...(action ? { action } : {}),
    });
    if (action?.status === 'recovery_required') {
      this.deps.ui.onNotice(action.summary, 'warning');
      return { kind: 'stop', outcome: 'blocked', summary: action.summary };
    }
    if (verdict?.ok === false && verdict.failure === 'intent') {
      this.deps.ui.onNotice(
        `The page did not end up as approved: ${verdict.observed}.`,
        'warning',
      );
    }
    return undefined;
  }

  private async complete(
    call: ToolCall,
    round: number,
    result: ToolCheckpointResult,
  ): Promise<void> {
    await this.deps.lifecycle.completed(call, round, result);
  }
}

export type ToolRecoveryDecision =
  | { kind: 'retry' }
  | { kind: 'complete'; content: string }
  | { kind: 'block'; message: string };

/** 根据持久模型绑定和当前页面能力决定 pending call 是否允许在新进程中执行。 */
export function decideToolRecovery(
  call: ToolCall,
  binding: RunCapabilityBinding | undefined,
  current: ActiveCapabilitySet,
): ToolRecoveryDecision {
  if (call.name === BROWSER_TOOL_NAME) {
    const parsed = parseBrowserCall(call.rawArguments);
    if (!parsed.ok) return { kind: 'complete', content: parsed.message };
    if (classify(parsed.command) !== 'read') {
      return {
        kind: 'block',
        message: 'An interrupted browser change was not replayed after restart.',
      };
    }
    if (parsed.command.some((part) => /^@?e\d+$/.test(part.trim()))) {
      return {
        kind: 'complete',
        content: 'This read was not replayed because its browser element reference expired during restart. Use the current live snapshot and replan.',
      };
    }
    return { kind: 'retry' };
  }

  if (
    call.name === KNOWLEDGE_TOOL_NAME
    || call.name === RETRIEVE_EVIDENCE_TOOL_NAME
    || call.name === FINISH_TOOL_NAME
  ) return { kind: 'retry' };

  if (call.name === BROWSER_BATCH_TOOL_NAME || call.name === BROWSER_CHOOSE_TOOL_NAME) {
    return {
      kind: 'block',
      message: 'An interrupted browser change was not replayed after restart.',
    };
  }

  if (binding) {
    if (binding.effect !== 'read') {
      return {
        kind: 'block',
        message: 'An interrupted page capability change was not replayed after restart.',
      };
    }
    const capability = capabilityForTool(call.name, current.capabilities);
    if (
      capability
      && capability.id === binding.capabilityId
      && capability.fingerprint === binding.fingerprint
    ) return { kind: 'retry' };
    return {
      kind: 'complete',
      content: 'This read-only page capability was not replayed because its page activation or artifact fingerprint changed after restart. Inspect the current page and replan.',
    };
  }

  return {
    kind: 'block',
    message: `The interrupted tool "${call.name}" is not safe to replay after restart.`,
  };
}

function addKnowledgeUsed(trajectory: Trajectory, names: readonly string[]): void {
  for (const name of names) {
    if (!trajectory.knowledgeUsed.includes(name)) trajectory.knowledgeUsed.push(name);
  }
}

function applyArrival(
  trajectory: Trajectory,
  arrival: { snapshot: string; url: string } | undefined,
): void {
  if (!arrival) return;
  trajectory.snapshotBeforeLastWrite = arrival.snapshot;
  trajectory.urlBeforeLastWrite = arrival.url;
}

function verificationOf(
  outcome: ChannelOutcome | VerifiedChannelOutcome,
) {
  return outcome.kind === 'ran' && 'verdict' in outcome
    ? outcome.verdict
    : undefined;
}

function actionResult(
  actionId: string,
  outcome: ChannelOutcome | VerifiedChannelOutcome,
  verdict: ReturnType<typeof verificationOf>,
  auditRecorded: boolean,
): CommitActionResult {
  if (outcome.kind === 'refused') {
    return {
      actionId,
      status: 'cancelled',
      auditRecorded,
      summary: 'The browser write was cancelled before execution.',
    };
  }
  if (!auditRecorded) {
    return {
      actionId,
      status: 'recovery_required',
      auditRecorded: false,
      summary: 'The browser write may have run, but its durable audit record could not be committed.',
    };
  }
  if (!verdict) {
    return {
      actionId,
      status: 'recovery_required',
      auditRecorded: true,
      summary: 'The browser write ran, but no external verification result was available.',
    };
  }
  return {
    actionId,
    status: verdict.ok ? 'verified' : 'failed',
    auditRecorded: true,
    summary: verdict.ok
      ? 'The browser write was externally verified.'
      : 'The browser write failed external verification.',
  };
}
