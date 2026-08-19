import type { PermissionLevel } from '../../runtime/config/config.js';
import type { SensitivityReason, WriteSensitivity } from './sensitivity.js';

/**
 * 一次性批准凭证。
 *
 * 只有 Gate 能签发；签发时绑定目标身份与页面状态，消费一次后立即失效。该结构使绕过
 * Gate、重用批准以及页面变化后继续执行在类型或校验层面无法成立。
 *
 * credential 同时固化批准来源和当时权限，不能事后从当前配置推导，否则审计会把
 * “现在的权限”误当成“写入发生时的权限”。
 */

const CREDENTIAL_BRAND = Symbol('ApprovalCredential');

/** 该写入由用户确认还是权限策略自动放行。 */
export type ApprovalMode = 'human' | 'auto';

/** 复制到最终执行审计中的 durable human decision 引用。 */
export type ApprovalReference = {
  requestId: string;
  decidedAt: string;
};

export interface ApprovalCredential {
  readonly [CREDENTIAL_BRAND]: true;
  readonly id: string;
  readonly target: string;
  /**
   * 目标表格列是否参与绑定。表格中多个单元格可能共享相同 role/name，仅绑定该文本会
   * 允许批准一个单元格却写入另一个；加入列身份后才能区分。
   *
   * false 表示页面无列信息或无法读取几何信息，不代表跳过通用目标校验。该事实必须固化
   * 在 credential 上，因为读取审计时页面早已变化，无法再可靠推导签发时检查了什么。
   */
  readonly columnVerified: boolean;
  readonly pageDigest: string;
  readonly issuedAt: string;
  readonly before: unknown;
  readonly after: unknown;
  /** human 表示确认卡获批，auto 表示权限策略自动放行。 */
  readonly approvalMode: ApprovalMode;
  /** 签发时生效的权限级别。 */
  readonly permissionLevel: PermissionLevel;
  /** 询问前完成的普通/敏感分类。 */
  readonly sensitivity: WriteSensitivity;
  /** 敏感原因；普通写入不存在该字段。 */
  readonly sensitivityReason?: SensitivityReason;
  readonly approvalReference?: ApprovalReference;
  used: boolean;
}

export interface CredentialRequest {
  target: string;
  columnVerified?: boolean;
  pageDigest: string;
  before: unknown;
  after: unknown;
  approvalMode: ApprovalMode;
  permissionLevel: PermissionLevel;
  sensitivity: WriteSensitivity;
  sensitivityReason?: SensitivityReason;
  approvalReference?: ApprovalReference;
}

/** 创建批准 credential；运行时只允许 Gate 调用。 */
export function createCredential(params: CredentialRequest): ApprovalCredential {
  return {
    [CREDENTIAL_BRAND]: true,
    id: generateId(),
    target: params.target,
    columnVerified: params.columnVerified ?? false,
    pageDigest: params.pageDigest,
    issuedAt: new Date().toISOString(),
    before: params.before,
    after: params.after,
    approvalMode: params.approvalMode,
    permissionLevel: params.permissionLevel,
    sensitivity: params.sensitivity,
    ...(params.sensitivityReason ? { sensitivityReason: params.sensitivityReason } : {}),
    ...(params.approvalReference
      ? { approvalReference: { ...params.approvalReference } }
      : {}),
    used: false,
  };
}

/** 判断一个值是否为合法且尚未消费的 credential。 */
export function isValidCredential(value: unknown): value is ApprovalCredential {
  return (
    typeof value === 'object' &&
    value !== null &&
    CREDENTIAL_BRAND in value &&
    'used' in value &&
    value.used === false
  );
}

/** 消费 credential；调用后不可再次使用。 */
export function consumeCredential(credential: ApprovalCredential): void {
  credential.used = true;
}

function generateId(): string {
  // 该 ID 仅需在会话内区分审计记录，不承担密码学安全职责。
  return Math.random().toString(16).slice(2, 10);
}
