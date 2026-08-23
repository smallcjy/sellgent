import type { Channel, VerifiedChannelOutcome } from '../channel/channel.js';
import {
  approvalBatchPresentationDigest,
  approvalCapabilityPayloadDigest,
  type ActionAuthorizationPlan,
  type ApprovalPresentation,
} from '../approval/contract.js';
import {
  durableEffectContract,
  durableFactDigest,
  durableIntentDigest,
  type DurableEffectSource,
} from '../durable/effectContract.js';
import {
  CapabilityRuntime,
  type CapabilityWritePlan,
  type PageCapabilityInvocation,
} from '../capability/host/runtime.js';
import type { Perception } from '../perception/perception.js';
import type { PermissionLevel } from '../../runtime/config/config.js';
import type {
  ApprovalCredential,
  ApprovalMode,
  ApprovalReference,
  CredentialRequest,
} from './credential.js';
import {
  askBatchConfirmation,
  type AskFn,
  type ConfirmStrength,
  type WriteIntent,
} from './confirmation.js';
import { classifySensitivity, type SensitivityReason } from './sensitivity.js';
import type {
  PendingApprovalReview,
  PreparedWriteAction,
  WriteLifecycle,
} from './writeFlow.js';

export interface CompositeFlowDeps {
  channel: Channel;
  perception: Perception;
  capabilityRuntime: CapabilityRuntime;
  ask: AskFn;
  onBeforeAsk: () => void;
  onAutoApproved: (summary: string) => void;
  onCorrection: (correction: string, proposed: string) => void;
  decide: (sensitivity: 'ordinary' | 'sensitive') => {
    ask: boolean;
    strength?: ConfirmStrength;
  };
  permissionLevel: () => PermissionLevel;
  pageDigest: (signal?: AbortSignal) => Promise<string>;
  issueCredential: (request: CredentialRequest) => ApprovalCredential;
  witnessPage: (signal?: AbortSignal) => Promise<void>;
}

/** authorized Capability Action 恢复时必须重新证明的持久摘要。 */
export type AuthorizedCompositeBinding = {
  durablePageDigest: string;
  intentDigest: string;
  payloadDigest: string;
  presentationDigest: string;
  approvalMode: ApprovalMode;
  permissionLevel: PermissionLevel;
  sensitivity: 'ordinary' | 'sensitive';
  sensitivityReason?: SensitivityReason;
  approvalReference?: ApprovalReference;
};

/** pending Capability approval 的实时重建绑定。 */
export type PendingCompositeApprovalBinding = {
  requestId: string;
  strength: ConfirmStrength;
  durablePageDigest: string;
  intentDigest: string;
  payloadDigest: string;
  presentationDigest: string;
};

/**
 * 将 Capability 生成的多单元格 manifest 作为一个人类决策处理，同时把每个目标的旧值、
 * 新值和 sensitivity 展示在确认卡中。批准后必须重新生成并比对 manifest，页面或 artifact
 * 身份变化时整批拒绝，避免按过期计划执行固定程序。
 */
export async function requestCompositeWrite(
  deps: CompositeFlowDeps,
  invocation: PageCapabilityInvocation,
  purpose: string | undefined,
  signal?: AbortSignal,
  lifecycle?: WriteLifecycle,
): Promise<VerifiedChannelOutcome> {
  const prepared = await deps.capabilityRuntime.prepareCompositeWrite(invocation, signal);
  if (!prepared.ok) {
    return {
      kind: 'refused',
      reason: 'capability-preflight-failed',
      message: prepared.message,
    };
  }

  let plan = prepared.plan;
  if (plan.targets.length === 0) {
    return {
      kind: 'refused',
      reason: 'no-supported-targets',
      message: plan.emptyMessage,
    };
  }

  const context = compositeContext(invocation, plan, purpose);
  const { intents, fullPurpose, anySensitive } = context;
  const decision = deps.decide(anySensitive ? 'sensitive' : 'ordinary');
  const authorization: ActionAuthorizationPlan = {
    mode: decision.ask ? 'human' : 'auto',
    permissionLevel: deps.permissionLevel(),
    ...(decision.ask ? { strength: decision.strength! } : {}),
    sensitivity: anySensitive ? 'sensitive' : 'ordinary',
    payloadDigest: context.payloadDigest,
    presentationDigest: context.presentationDigest,
  };
  let preparedAction: PreparedWriteAction | undefined;
  if (lifecycle) {
    preparedAction = await lifecycle.intentPrepared({
      verb: context.verb,
      pageDigest: plan.pageDigest,
      effect: context.effect,
      authorization,
    });
    if (preparedAction.kind === 'duplicate') {
      return {
        kind: 'refused',
        reason: 'duplicate_write',
        message: preparedAction.message,
      };
    }
  }
  let approvalMode: ApprovalMode = 'auto';
  let approvalReference: ApprovalReference | undefined;
  if (decision.ask) {
    approvalMode = 'human';
    deps.onBeforeAsk();
    let result: Awaited<ReturnType<typeof askBatchConfirmation>>;
    try {
      result = await askBatchConfirmation(intents, fullPurpose, deps.ask, decision.strength!);
    } finally {
      lifecycle?.approvalSettled();
    }
    if (result.decision !== 'approved') {
      if (result.correction) {
        deps.onCorrection(result.correction, batchSummary(intents, fullPurpose));
      }
      return {
        kind: 'refused',
        reason: 'not_approved',
        message: 'The user did not approve this capability manifest, so the page was not touched.',
      };
    }
    approvalReference = lifecycle ? await lifecycle.approvalGranted() : undefined;
  } else {
    deps.onAutoApproved(`${plan.targets.length} capability writes (auto-approved)`);
  }

  // 批准后重新生成完整 manifest；仅 URL 相同不足以证明虚拟行、旧值和 artifact 身份未变。
  const refreshed = await deps.capabilityRuntime.prepareCompositeWrite(invocation, signal);
  if (!refreshed.ok || refreshed.plan.binding !== plan.binding) {
    return {
      kind: 'refused',
      reason: 'page-changed-after-approval',
      message: 'The page or approved capability manifest changed after preflight. Nothing was written.',
    };
  }
  plan = refreshed.plan;
  const pageDigest = await deps.pageDigest(signal);
  if (pageDigest !== plan.pageDigest) {
    return {
      kind: 'refused',
      reason: 'page-changed-after-approval',
      message: 'The page changed after preflight. Nothing was written.',
    };
  }
  const credential = compositeCredential(deps, plan, {
    approvalMode,
    permissionLevel: authorization.permissionLevel,
    sensitivity: authorization.sensitivity,
    ...(approvalReference ? { approvalReference } : {}),
  });
  await lifecycle?.dispatchStarted();
  return deps.capabilityRuntime.applyCompositeWrite(plan, credential, signal);
}

/** 使用实时表格重新展示一个 durable pending Capability approval，不签发凭证或写页面。 */
export async function reviewPendingCompositeApproval(
  deps: CompositeFlowDeps,
  invocation: PageCapabilityInvocation,
  purpose: string | undefined,
  binding: PendingCompositeApprovalBinding,
  signal?: AbortSignal,
): Promise<PendingApprovalReview> {
  const prepared = await deps.capabilityRuntime.prepareCompositeWrite(invocation, signal);
  if (!prepared.ok || prepared.plan.targets.length === 0) {
    return {
      kind: 'invalid',
      message: prepared.ok
        ? prepared.plan.emptyMessage
        : prepared.message,
    };
  }
  const context = compositeContext(invocation, prepared.plan, purpose);
  const effect = durableEffectContract(context.effect, false);
  if (
    durableFactDigest(prepared.plan.pageDigest) !== binding.durablePageDigest
    || context.payloadDigest !== binding.payloadDigest
    || context.presentationDigest !== binding.presentationDigest
    || durableIntentDigest({
      verb: context.verb,
      pageDigest: binding.durablePageDigest,
      effect,
    }) !== binding.intentDigest
  ) {
    return {
      kind: 'invalid',
      message: 'The live capability approval facts no longer match the durable request.',
    };
  }
  deps.onBeforeAsk();
  const result = await askBatchConfirmation(
    context.intents,
    context.fullPurpose,
    deps.ask,
    binding.strength,
  );
  return result.decision === 'approved'
    ? { kind: 'approved' }
    : {
        kind: 'not_approved',
        ...(result.correction ? { correction: result.correction } : {}),
      };
}

/** 从 durable authorized 边界恢复 Capability 写；重新扫描不匹配时零写入停止。 */
export async function executeAuthorizedCompositeWrite(
  deps: CompositeFlowDeps,
  invocation: PageCapabilityInvocation,
  purpose: string | undefined,
  binding: AuthorizedCompositeBinding,
  signal?: AbortSignal,
  lifecycle?: Pick<WriteLifecycle, 'dispatchStarted'>,
): Promise<VerifiedChannelOutcome> {
  const prepared = await deps.capabilityRuntime.prepareCompositeWrite(invocation, signal);
  if (!prepared.ok || prepared.plan.targets.length === 0) {
    return changedCompositeAfterApproval(
      prepared.ok ? prepared.plan.emptyMessage : prepared.message,
    );
  }
  const plan = prepared.plan;
  const context = compositeContext(invocation, plan, purpose);
  const livePageDigest = durableFactDigest(plan.pageDigest);
  const liveIntentDigest = durableIntentDigest({
    verb: context.verb,
    pageDigest: livePageDigest,
    effect: durableEffectContract(context.effect, false),
  });
  if (
    livePageDigest !== binding.durablePageDigest
    || liveIntentDigest !== binding.intentDigest
    || context.payloadDigest !== binding.payloadDigest
    || context.presentationDigest !== binding.presentationDigest
  ) {
    return changedCompositeAfterApproval(
      'The page, artifact, manifest, or approval presentation changed after approval.',
    );
  }
  const pageDigest = await deps.pageDigest(signal);
  if (pageDigest !== plan.pageDigest) {
    return changedCompositeAfterApproval('The page changed after approval.');
  }
  const credential = compositeCredential(deps, plan, binding);
  await lifecycle?.dispatchStarted();
  return deps.capabilityRuntime.applyCompositeWrite(plan, credential, signal);
}

type CompositeContext = {
  verb: string;
  intents: WriteIntent[];
  fullPurpose: string;
  anySensitive: boolean;
  payloadDigest: string;
  presentationDigest: string;
  effect: DurableEffectSource;
};

function compositeContext(
  invocation: PageCapabilityInvocation,
  plan: CapabilityWritePlan,
  purpose: string | undefined,
): CompositeContext {
  const intents: WriteIntent[] = plan.targets.map((target) => {
    const sensitivity = classifySensitivity({
      verb: target.verb,
      args: target.args,
      targetLabel: target.label,
    });
    return {
      verb: target.verb,
      args: target.args,
      targetLabel: target.label,
      ...(target.groupLabel ? { groupLabel: target.groupLabel } : {}),
      before: target.before,
      after: target.after,
      sensitivity,
    };
  });
  const fullPurpose = [purpose?.trim() || invocation.operation.progress, ...plan.notes]
    .filter(Boolean)
    .join(' ');
  const presentations: ApprovalPresentation[] = intents.map((intent) => ({
    verb: intent.verb,
    args: intent.args,
    ...(intent.targetLabel ? { targetLabel: intent.targetLabel } : {}),
    before: intent.before,
    ...(intent.after !== undefined ? { after: intent.after } : {}),
    sensitivity: {
      level: intent.sensitivity?.level ?? 'ordinary',
      ...(intent.sensitivity?.reason ? { reason: intent.sensitivity.reason } : {}),
    },
  }));
  return {
    verb: `capability:${invocation.capability.id}/${invocation.operation.name}`,
    intents,
    fullPurpose,
    anySensitive: intents.some((intent) => intent.sensitivity?.level === 'sensitive'),
    payloadDigest: approvalCapabilityPayloadDigest({
      capabilityId: invocation.capability.id,
      fingerprint: invocation.capability.fingerprint,
      operationName: invocation.operation.name,
      operationInput: invocation.input,
    }),
    presentationDigest: approvalBatchPresentationDigest(presentations, fullPurpose),
    effect: {
      kind: 'capability_manifest',
      capabilityId: invocation.capability.id,
      fingerprint: invocation.capability.fingerprint,
      operationName: invocation.operation.name,
      input: invocation.input,
      targetIds: plan.targets.map((target) => target.id),
      expectedBefore: plan.expectedBefore,
      expectedAfter: plan.expectedAfter,
    },
  };
}

function compositeCredential(
  deps: CompositeFlowDeps,
  plan: CapabilityWritePlan,
  authorization: {
    approvalMode: ApprovalMode;
    permissionLevel: PermissionLevel;
    sensitivity: 'ordinary' | 'sensitive';
    sensitivityReason?: SensitivityReason;
    approvalReference?: ApprovalReference;
  },
): ApprovalCredential {
  return deps.issueCredential({
    target: `capability-manifest:${plan.binding}`,
    columnVerified: plan.columnVerified,
    pageDigest: plan.pageDigest,
    before: plan.targets.map((target) => ({
      id: target.id,
      value: target.before,
    })),
    after: plan.targets.map((target) => ({
      id: target.id,
      value: target.after,
    })),
    approvalMode: authorization.approvalMode,
    permissionLevel: authorization.permissionLevel,
    sensitivity: authorization.sensitivity,
    ...(authorization.sensitivityReason
      ? { sensitivityReason: authorization.sensitivityReason }
      : {}),
    ...(authorization.approvalReference
      ? { approvalReference: authorization.approvalReference }
      : {}),
  });
}

function changedCompositeAfterApproval(message: string): VerifiedChannelOutcome {
  const suffix = message.trim().replace(/\s*Nothing was written\.\s*$/i, '');
  return {
    kind: 'refused',
    reason: 'page-changed-after-approval',
    message: `${suffix} Nothing was written.`,
  };
}

function batchSummary(intents: readonly WriteIntent[], purpose: string | undefined): string {
  if (purpose?.trim()) return purpose.trim();
  return `batch: ${intents.length} writes`;
}
