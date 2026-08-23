import type {
  ChannelOutcome,
  VerifiedChannelOutcome,
} from '../channel/channel.js';
import type { DurableToolInvocation } from '../durable/actionPlan.js';
import type { DurableAction } from '../durable/run.js';
import type { Gate } from '../gate/gate.js';
import type { WriteLifecycle } from '../gate/writeFlow.js';
import { renderVerdict } from '../gate/judge.js';
import {
  type ActiveCapabilitySet,
  CapabilityManager,
  capabilityForId,
  capabilityForTool,
} from '../capability/host/manager.js';
import { CapabilityRuntime } from '../capability/host/runtime.js';
import type { InstalledCapability } from '../capability/sdk/types.js';
import { rememberCapabilityExperience } from '../memory/memoryService.js';
import { debugLog } from '../../runtime/logging/debug.js';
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
    lifecycle?: WriteLifecycle,
    signal?: AbortSignal,
  ): Promise<CapabilityExecutionResult> {
    const capability = planned.operationName
      ? capabilityForId(planned.capabilityId, disclosed.capabilities)
      : capabilityForTool(planned.toolName, disclosed.capabilities);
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

    const allowed = planned.operationName
      ? await this.deps.manager.allowsCapability(
          disclosed,
          planned.capabilityId,
          planned.fingerprint,
          signal,
        )
      : await this.deps.manager.allows(disclosed, planned.toolName, signal);
    if (!allowed) {
      return {
        kind: 'rejected',
        content: capability.kind === 'page'
          ? `The ${capability.id} page capability is not active on the current page. Navigate to a page where it is supported, then inspect it before trying again.`
          : `The ${capability.id} domain capability is no longer installed with the disclosed fingerprint.`,
      };
    }

    const resolved = planned.operationName
      ? this.deps.runtime.bindOperation(capability, planned.operationName, planned.input)
      : this.deps.runtime.bind(capability, planned.toolName, planned.input);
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
      try {
        const experience = await rememberCapabilityExperience(
          capability,
          operation.name,
          outcome,
        );
        if (experience) {
          debugLog(
            `Capability experience recorded: ${capability.id}#${capability.fingerprint.slice(0, 12)} ${operation.name} read-only`,
          );
        }
      } catch {
        // Memory is an optional post-execution benefit and cannot break the user task.
      }
      return this.result(capability, command, purpose, outcome, 0);
    }

    if (invocation.kind !== 'page') {
      return {
        kind: 'rejected',
        content: 'A Domain capability cannot declare or execute a browser write.',
      };
    }
    const purpose = capabilityPurpose(invocation.input) || operation.progress;
    this.deps.ui.onProgress(purpose, command);
    const outcome = await this.deps.gate.requestCompositeWrite(
      invocation,
      purpose,
      signal,
      lifecycle,
    );
    const writes = outcome.kind === 'ran' ? 1 : 0;
    if (writes > 0) this.deps.manager.invalidate();
    const ok = outcome.kind === 'ran' && (outcome.verdict == null || outcome.verdict.ok);
    this.deps.ui.onProgressDone?.(ok);
    return this.result(capability, command, purpose, outcome, writes);
  }

  /** 恢复已授权、尚未 dispatch 的复合写；重新绑定实时 capability 后才允许 Gate 复核。 */
  async executeAuthorized(
    planned: PlannedCapabilityInvocation,
    disclosed: ActiveCapabilitySet,
    action: DurableAction,
    lifecycle: Pick<WriteLifecycle, 'dispatchStarted'>,
    signal?: AbortSignal,
  ): Promise<CapabilityExecutionResult> {
    const authorization = action.authorization;
    const reconciliation = action.reconciliation;
    if (
      !planned.operationName
      || action.status !== 'authorized'
      || authorization?.status !== 'approved'
      || reconciliation.kind !== 'capability_manifest'
      || reconciliation.capabilityId !== planned.capabilityId
      || reconciliation.fingerprint !== planned.fingerprint
      || reconciliation.operationName !== planned.operationName
    ) {
      return {
        kind: 'rejected',
        content: 'The authorized capability Action does not match its persisted manifest invocation.',
      };
    }
    const capability = capabilityForId(planned.capabilityId, disclosed.capabilities);
    if (
      !capability
      || capability.fingerprint !== planned.fingerprint
      || !(await this.deps.manager.allowsCapability(
        disclosed,
        planned.capabilityId,
        planned.fingerprint,
        signal,
      ))
    ) {
      return {
        kind: 'rejected',
        content: 'The authorized page capability is no longer active with the approved plugin.',
      };
    }
    const resolved = this.deps.runtime.bindOperation(
      capability,
      planned.operationName,
      planned.input,
    );
    if (!resolved.ok) return { kind: 'rejected', content: resolved.message };
    if (resolved.invocation.kind !== 'page' || resolved.invocation.operation.effect !== 'composite-write') {
      return { kind: 'rejected', content: 'The authorized capability Action is not a Page write.' };
    }

    const purpose = capabilityPurpose(resolved.invocation.input)
      || resolved.invocation.operation.progress;
    const command = ['capability', capability.id, resolved.invocation.operation.name];
    this.deps.ui.onProgress(purpose, command);
    const outcome = await this.deps.gate.executeAuthorizedCompositeWrite(
      resolved.invocation,
      purpose,
      {
        durablePageDigest: action.pageDigest,
        intentDigest: action.intentDigest,
        payloadDigest: authorization.payloadDigest,
        presentationDigest: authorization.presentationDigest,
        approvalMode: authorization.mode,
        permissionLevel: authorization.permissionLevel,
        sensitivity: authorization.sensitivity,
        ...(authorization.sensitivityReason
          ? { sensitivityReason: authorization.sensitivityReason }
          : {}),
        ...(authorization.mode === 'human'
          ? {
              approvalReference: {
                requestId: authorization.requestId,
                decidedAt: authorization.decidedAt!,
              },
            }
          : {}),
      },
      signal,
      lifecycle,
    );
    const writes = outcome.kind === 'ran' ? 1 : 0;
    if (writes > 0) this.deps.manager.invalidate();
    const ok = outcome.kind === 'ran' && (outcome.verdict == null || outcome.verdict.ok);
    this.deps.ui.onProgressDone?.(ok);
    return this.result(capability, command, purpose, outcome, writes);
  }

  private result(
    capability: InstalledCapability,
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
