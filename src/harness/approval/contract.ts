import { createHash } from 'node:crypto';
import type { PermissionLevel } from '../../runtime/config/config.js';
import type { JsonValue } from '../memory/capability/types.js';
import type {
  SensitivityReason,
  WriteSensitivity,
} from '../gate/sensitivity.js';

/** 用户批准写入时所需的交互强度。 */
export type ApprovalStrength = 'confirm' | 'strong';

/**
 * Gate 交给展示层的一次审批卡片。
 *
 * @property verb - 将要执行的浏览器写动词。
 * @property args - 当前进程内使用的完整命令参数；不得写入 Approval State。
 * @property targetLabel - 实时页面提供的人类可读目标名称。
 * @property before - 审批前从页面读取的当前值或状态。
 * @property after - 用户正在批准的目标值或状态。
 * @property purpose - 模型提供的单行语义目的。
 * @property sensitivity - Gate 在展示前确定的安全等级。
 * @property requestId - durable approval request 的稳定身份。
 *
 * @remarks
 * 该结构只在当前进程内用于展示。持久层保存它的摘要，恢复时必须从实时页面重建。
 */
export type ApprovalPresentation = {
  verb: string;
  args: readonly string[];
  targetLabel?: string;
  before: unknown;
  after?: unknown;
  purpose?: string;
  sensitivity: {
    level: WriteSensitivity;
    reason?: SensitivityReason;
  };
  requestId?: string;
};

/**
 * Action intent commit 时冻结的授权策略和摘要。
 *
 * @property mode - human 表示必须等待确认；auto 表示当前权限策略已经授权。
 * @property permissionLevel - 判定授权时生效的权限级别。
 * @property strength - human 模式的确认强度。
 * @property sensitivity - Gate 判定的写入安全等级。
 * @property sensitivityReason - 敏感动作的确定性原因。
 * @property payloadDigest - 排除旧浏览器 ref 后的命令参数摘要。
 * @property presentationDigest - 用户所见目的、目标和前后状态的摘要。
 */
export type ActionAuthorizationPlan = {
  mode: 'human' | 'auto';
  permissionLevel: PermissionLevel;
  strength?: ApprovalStrength;
  sensitivity: WriteSensitivity;
  sensitivityReason?: SensitivityReason;
  payloadDigest: string;
  presentationDigest: string;
};

/**
 * Durable Action 持有的授权事实。
 *
 * @property mode - 授权来源；human 与权限策略自动放行保持可区分。
 * @property status - pending 尚未决定，approved/rejected 是不可覆盖的终态决定。
 * @property permissionLevel - 请求或自动授权创建时生效的权限级别。
 * @property strength - human 请求要求的确认强度。
 * @property sensitivity - 请求创建时的安全等级。
 * @property sensitivityReason - 敏感动作的分类原因。
 * @property payloadDigest - 与被批准 ref-free payload 绑定的摘要。
 * @property presentationDigest - 与确认卡语义事实绑定的摘要。
 * @property requestId - human 请求的稳定、幂等身份。
 * @property requestedAt - human 请求 durable commit 的时间。
 * @property decidedAt - human 决定 durable commit 的时间。
 * @property authorizedAt - policy 自动授权 durable commit 的时间。
 */
export type DurableActionAuthorization =
  | {
      mode: 'human';
      status: 'pending' | 'approved' | 'rejected';
      permissionLevel: PermissionLevel;
      strength: ApprovalStrength;
      sensitivity: WriteSensitivity;
      sensitivityReason?: SensitivityReason;
      payloadDigest: string;
      presentationDigest: string;
      requestId: string;
      requestedAt: string;
      decidedAt?: string;
    }
  | {
      mode: 'auto';
      status: 'approved';
      permissionLevel: PermissionLevel;
      sensitivity: WriteSensitivity;
      sensitivityReason?: SensitivityReason;
      payloadDigest: string;
      presentationDigest: string;
      authorizedAt: string;
    };

/** 为一次工具调用生成不包含 target ref 的稳定 payload 摘要。 */
export function approvalPayloadDigest(command: readonly string[]): string {
  return digest({
    verb: command[0] ?? '',
    argsAfterTarget: command.slice(2),
  });
}

/** 为用户实际审阅的语义事实生成稳定摘要。 */
export function approvalPresentationDigest(
  presentation: ApprovalPresentation,
): string {
  return digest(canonicalPresentation(presentation));
}

/** 将复合写确认卡上展示的完整 intent 集合绑定到一个 durable approval。 */
export function approvalBatchPresentationDigest(
  presentations: readonly ApprovalPresentation[],
  purpose: string | undefined,
): string {
  return digest({
    purpose: purpose?.trim() ?? null,
    presentations: presentations.map(canonicalPresentation),
  });
}

/** 将通用页面能力调用冻结为不依赖私有工具名或临时 DOM ref 的 payload 摘要。 */
export function approvalCapabilityPayloadDigest(input: {
  capabilityId: string;
  fingerprint: string;
  operationName: string;
  operationInput: JsonValue;
}): string {
  return digest({
    capabilityId: input.capabilityId,
    fingerprint: input.fingerprint,
    operationName: input.operationName,
    operationInput: input.operationInput,
  });
}

function canonicalPresentation(presentation: ApprovalPresentation): object {
  return {
    verb: presentation.verb,
    targetLabel: presentation.targetLabel?.trim() ?? null,
    before: normalizedFact(presentation.before),
    after: normalizedFact(presentation.after),
    purpose: presentation.purpose?.trim() ?? null,
    sensitivity: {
      level: presentation.sensitivity.level,
      reason: presentation.sensitivity.reason ?? null,
    },
  };
}

/** 将 Action 语义与确认卡摘要绑定成可跨进程复用的 request ID。 */
export function durableApprovalRequestId(
  actionId: string,
  intentDigest: string,
  payloadDigest: string,
  presentationDigest: string,
): string {
  return `approval_${digest({
    actionId,
    intentDigest,
    payloadDigest,
    presentationDigest,
  })}`;
}

function digest(value: object): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function normalizedFact(value: unknown): string | null {
  return value === undefined ? null : String(value ?? '').trim();
}
