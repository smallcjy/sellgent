import type {
  ChannelOutcome,
  VerifiedChannelOutcome,
} from '../channel/channel.js';
import type { DurableToolInvocation } from '../durable/actionPlan.js';
import type { Gate } from '../gate/gate.js';
import { renderVerdict } from '../gate/judge.js';
import {
  type ActiveCapabilitySet,
  CapabilityManager,
  capabilityForTool,
  type PageCapability,
} from '../memory/capability/manager.js';
import { CapabilityRuntime } from '../memory/capability/runtime.js';
import { renderResult } from './browserExecution.js';
import { capabilityPurpose } from './toolProtocol.js';

type PlannedCapabilityInvocation = Extract<DurableToolInvocation, { kind: 'capability' }>;

interface CapabilityExecutionUI {
  onProgress(purpose: string, command: readonly string[]): void;
  onProgressDone?(ok: boolean): void;
}

interface CapabilityExecutionDeps {
  manager: CapabilityManager;
  runtime: CapabilityRuntime;
  gate: Gate;
  ui: CapabilityExecutionUI;
}

export type CapabilityExecutionResult =
  | { kind: 'not_capability' }
  | { kind: 'rejected'; content: string }
  | {
      kind: 'executed';
      command: string[];
      purpose: string;
      outcome: ChannelOutcome | VerifiedChannelOutcome;
      content: string;
      writes: number;
    };

/**
 * 执行当前模型回合已披露的 Capability。分发前重新确认页面仍允许该工具；read 直接运行
 * 固定程序，composite-write 必须经 Gate，成功写入后使能力激活缓存失效。
 */
export class CapabilityExecutor {
  constructor(private readonly deps: CapabilityExecutionDeps) {}

  /** 未命中 Capability 时不消费调用；命中后所有拒绝都转换为可配对回填的工具结果。 */
  async execute(
    planned: PlannedCapabilityInvocation,
    disclosed: ActiveCapabilitySet,
    signal?: AbortSignal,
  ): Promise<CapabilityExecutionResult> {
    const capability = capabilityForTool(planned.toolName, disclosed.capabilities);
    if (!capability) return { kind: 'not_capability' };
    if (
      capability.id !== planned.capabilityId
      || capability.fingerprint !== planned.fingerprint
    ) {
      return {
        kind: 'rejected',
        content: 'The persisted capability binding does not match the disclosed artifact.',
      };
    }

    if (!(await this.deps.manager.allows(disclosed, planned.toolName, signal))) {
      return {
        kind: 'rejected',
        content: `The ${capability.id} page capability is not active on the current page. Navigate to a page where it is supported, then inspect it before trying again.`,
      };
    }

    const resolved = this.deps.runtime.bind(capability, planned.toolName, planned.input);
    if (!resolved.ok) return { kind: 'rejected', content: resolved.message };

    const { invocation } = resolved;
    const { operation } = invocation;
    const command = ['capability', capability.id, operation.name];
    if (operation.effect === 'read') {
      const purpose = operation.progress;
      this.deps.ui.onProgress(purpose, command);
      const outcome = await this.deps.runtime.executeRead(invocation, signal);
      const ok = outcome.kind === 'ran' && outcome.result.exitCode === 0;
      this.deps.ui.onProgressDone?.(ok);
      await this.deps.manager.recordVerifiedOperation(capability, planned.toolName, outcome);
      return this.result(capability, command, purpose, outcome, 0);
    }

    const purpose = capabilityPurpose(invocation.input) || operation.progress;
    this.deps.ui.onProgress(purpose, command);
    const outcome = await this.deps.gate.requestCompositeWrite(invocation, purpose, signal);
    const writes = outcome.kind === 'ran' ? 1 : 0;
    if (writes > 0) this.deps.manager.invalidate();
    const ok = outcome.kind === 'ran' && (outcome.verdict == null || outcome.verdict.ok);
    this.deps.ui.onProgressDone?.(ok);
    return this.result(capability, command, purpose, outcome, writes);
  }

  private result(
    capability: PageCapability,
    command: string[],
    purpose: string,
    outcome: ChannelOutcome | VerifiedChannelOutcome,
    writes: number,
  ): CapabilityExecutionResult {
    const body = outcome.kind === 'refused'
      ? outcome.message
      : [
          renderResult(outcome.result),
          'verdict' in outcome && outcome.verdict ? renderVerdict(outcome.verdict) : '',
        ].filter(Boolean).join('\n\n');
    return {
      kind: 'executed',
      command,
      purpose,
      outcome,
      writes,
      content: `[sellgent-capability: ${capability.id}]\n${body}`,
    };
  }
}
