import type { Channel, VerifiedChannelOutcome } from '../channel/channel.js';
import {
  CapabilityRuntime,
  type CapabilityInvocation,
} from '../memory/capability/runtime.js';
import type { Perception } from '../perception/perception.js';
import type { RiskLevel } from '../../runtime/logging/operationLog.js';
import type { PermissionLevel } from '../../runtime/config/config.js';
import type { DurableAction } from '../session/sessionStore.js';
import { SemanticTargetResolver } from '../perception/semanticTarget.js';
import {
  createCredential,
  type ApprovalCredential,
  type CredentialRequest,
} from './credential.js';
import type { AskFn, ConfirmStrength } from './confirmation.js';
import { RefWitness } from './refFreshness.js';
import {
  requestBatchWrite,
  reviewPendingApproval,
  requestWrite,
  type PendingApprovalReview,
  type WriteLifecycle,
  type WriteFlowDeps,
} from './writeFlow.js';
import {
  requestChoose,
  requestCompositeWrite,
  type ChooseSpec,
  type CompositeFlowDeps,
} from './compositeFlow.js';

export type { ChooseSpec } from './compositeFlow.js';
export type {
  PreparedWriteAction,
  WriteLifecycle,
  WriteRecoveryIntent,
} from './writeFlow.js';

export interface GateDeps {
  channel: Channel;
  perception: Perception;
  ask: AskFn;
  onBeforeAsk?: () => void;
  onAutoApproved?: (summary: string) => void;
  onCorrection?: (correction: string, proposed: string) => void;
  permissionLevel: PermissionLevel;
}

/**
 * 唯一公开写入口，也是唯一的批准 credential 签发边界。
 *
 * flow 模块负责写前检查与执行时序；Gate 门面只保留可变权限策略、ref witness、
 * 页面绑定和 credential 签发，从而避免流程细节形成第二个安全入口。
 */
export class Gate {
  private readonly channel: Channel;
  private readonly perception: Perception;
  private readonly witness = new RefWitness();
  private readonly writeFlow: WriteFlowDeps;
  private readonly compositeFlow: CompositeFlowDeps;
  private readonly semanticTargets: SemanticTargetResolver;
  private permissionLevel: PermissionLevel;

  constructor(deps: GateDeps) {
    this.channel = deps.channel;
    this.perception = deps.perception;
    this.semanticTargets = new SemanticTargetResolver(deps.perception);
    this.permissionLevel = deps.permissionLevel;

    const onBeforeAsk = deps.onBeforeAsk ?? (() => {});
    const onAutoApproved = deps.onAutoApproved ?? (() => {});
    const onCorrection = deps.onCorrection ?? (() => {});
    const flowBoundary = {
      channel: deps.channel,
      perception: deps.perception,
      ask: deps.ask,
      onBeforeAsk,
      onAutoApproved,
      onCorrection,
      decide: (sensitivity: 'ordinary' | 'sensitive') => this.decide(sensitivity),
      permissionLevel: () => this.permissionLevel,
      pageDigest: (signal?: AbortSignal) => this.getPageDigest(signal),
      issueCredential: (request: CredentialRequest) => this.issueCredential(request),
    };
    this.writeFlow = {
      ...flowBoundary,
      witness: this.witness,
    };
    this.compositeFlow = {
      ...flowBoundary,
      capabilityRuntime: new CapabilityRuntime(deps.channel),
      witnessPage: (signal?: AbortSignal) => this.witnessPage(signal),
    };
  }

  getPermissionLevel(): PermissionLevel {
    return this.permissionLevel;
  }

  setPermissionLevel(level: PermissionLevel): void {
    this.permissionLevel = level;
  }

  /**
   * 记录后续写入必须继续匹配的页面身份。witness 与 freshness 必须使用同一种结构化
   * ref map；若混用模型文本 snapshot 和 JSON probe，未变化的容器名称也可能比较不等。
   */
  async witnessPage(signal?: AbortSignal): Promise<void> {
    this.witness.record(await this.perception.refMapWithColumns(signal));
  }

  async requestBatchWrite(
    commands: ReadonlyArray<readonly string[]>,
    purpose: string | undefined,
    signal?: AbortSignal,
  ): Promise<VerifiedChannelOutcome[]> {
    return requestBatchWrite(this.writeFlow, commands, purpose, signal);
  }

  async requestCompositeWrite(
    invocation: CapabilityInvocation,
    purpose: string | undefined,
    signal?: AbortSignal,
  ): Promise<VerifiedChannelOutcome> {
    return requestCompositeWrite(this.compositeFlow, invocation, purpose, signal);
  }

  async requestWrite(
    command: readonly string[],
    purpose: string | undefined,
    signal?: AbortSignal,
    lifecycle?: WriteLifecycle,
  ): Promise<VerifiedChannelOutcome> {
    return requestWrite(this.writeFlow, command, purpose, signal, lifecycle);
  }

  /**
   * 使用实时唯一 ref 重新展示一个进程中断的审批请求。
   *
   * @param action - 持有 pending human authorization 的 Durable Action。
   * @param command - 已提交模型结果中的原始命令；旧 target ref 会被丢弃。
   * @param purpose - 原工具调用的语义目的。
   * @param signal - 实时页面读取和终端输入的取消信号。
   * @returns 用户决定，或展示前发现绑定失效的原因。
   */
  async reviewPendingApproval(
    action: DurableAction,
    command: readonly string[],
    purpose: string | undefined,
    signal?: AbortSignal,
  ): Promise<PendingApprovalReview> {
    const authorization = action.authorization;
    if (
      action.status !== 'awaiting_approval'
      || authorization?.mode !== 'human'
      || authorization.status !== 'pending'
      || !action.target
    ) {
      return { kind: 'invalid', message: 'The durable action has no pending approval to review.' };
    }
    const resolved = await this.semanticTargets.resolve(action.target, signal);
    if (!resolved.ok) return { kind: 'invalid', message: resolved.reason };
    const freshCommand = [
      command[0] ?? action.verb,
      resolved.target.ref,
      ...command.slice(2),
    ];
    return reviewPendingApproval(
      this.writeFlow,
      freshCommand,
      purpose,
      {
        requestId: authorization.requestId,
        strength: authorization.strength,
        payloadDigest: authorization.payloadDigest,
        presentationDigest: authorization.presentationDigest,
      },
      signal,
    );
  }

  async requestChoose(
    spec: ChooseSpec,
    purpose: string | undefined,
    signal?: AbortSignal,
  ): Promise<VerifiedChannelOutcome> {
    return requestChoose(this.compositeFlow, spec, purpose, signal);
  }

  classifyRisk(command: readonly string[]): RiskLevel {
    const verb = command[0];
    if (verb === 'close' || verb === 'cookies' || verb === 'storage') return 'high';
    if (verb === 'fill' || verb === 'type' || verb === 'upload') return 'medium';
    return 'low';
  }

  describeLevel(level: PermissionLevel = this.permissionLevel): string {
    switch (level) {
      case 'default':
        return 'every change asks you first.';
      case 'accept-writes':
        return 'ordinary changes run without asking; payments, deletions, and credentials still ask.';
      case 'full-access':
        return 'nothing asks you, including payments, deletions, and credentials.';
    }
  }

  /** credential 的实际构造保持在 Gate 边界内，flow 只能请求签发。 */
  private issueCredential(request: CredentialRequest): ApprovalCredential {
    return createCredential(request);
  }

  private decide(
    sensitivity: 'ordinary' | 'sensitive',
  ): { ask: boolean; strength?: ConfirmStrength } {
    switch (this.permissionLevel) {
      case 'default':
        return {
          ask: true,
          strength: sensitivity === 'sensitive' ? 'strong' : 'confirm',
        };
      case 'accept-writes':
        return sensitivity === 'sensitive'
          ? { ask: true, strength: 'strong' }
          : { ask: false };
      case 'full-access':
        return { ask: false };
    }
  }

  private async getPageDigest(signal?: AbortSignal): Promise<string> {
    const url = await this.perception.currentUrl(signal);
    return url || '(unknown)';
  }
}
