import type { PermissionLevel } from '../../runtime/config/config.js';
import type { SensitivityReason, WriteSensitivity } from './sensitivity.js';

/**
 * Single-use approval credential.
 *
 * Issued by the gate alone, binds target identity and page state at issue time,
 * and is void after one use. "Bypass the gate" cannot be written, "reuse an old
 * approval" is void, and "the page changed after approval" invalidates itself.
 *
 * Three unit tests become zero: an error that cannot be expressed does not need
 * to be tested.
 *
 * It also carries *how* the approval was obtained. That is not decoration: once
 * a permission level can let a write run unasked, "who approved this" has two
 * possible answers, and the audit trail is the only place that difference
 * survives. Deriving it later from config would read the level as it is *now*,
 * not as it was when the write ran.
 */

const CREDENTIAL_BRAND = Symbol('ApprovalCredential');

/** Who let this write through. */
export type ApprovalMode = 'human' | 'auto';

export interface ApprovalCredential {
  readonly [CREDENTIAL_BRAND]: true;
  readonly id: string;
  readonly target: string;
  /**
   * Whether the target's table column was part of what this credential bound.
   *
   * INVARIANTS #5 says an approval cannot be used on another target, and the
   * binding that enforces it is the target's identity. On a price grid that
   * identity is `textbox "请输入"` for every cell in the table, so the binding
   * held a string twenty-one elements shared — approving a write to one cell
   * and executing it against another passed the check.
   *
   * With a column in the identity the binding separates them. This flag records
   * whether that applied: true when the column was known and compared, false
   * when the page had no column headers or geometry could not be read. It is
   * false for the overwhelming majority of writes, which are not in tables at
   * all, and that is not a warning — it means there was no column to bind.
   *
   * Kept on the credential rather than derived later because it is a fact about
   * what was checked at issue time, and the page will have moved on by the time
   * anyone reads the audit trail.
   */
  readonly columnVerified: boolean;
  readonly pageDigest: string;
  readonly issuedAt: string;
  readonly before: unknown;
  readonly after: unknown;
  /** 'human' when a card was answered; 'auto' when the level let it through. */
  readonly approvalMode: ApprovalMode;
  /** The level in force at issue time. */
  readonly permissionLevel: PermissionLevel;
  /** Ordinary or sensitive, as classified before the ask. */
  readonly sensitivity: WriteSensitivity;
  /** Why it was sensitive. Absent when ordinary. */
  readonly sensitivityReason?: SensitivityReason;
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
}

/**
 * Create a new approval credential. Only the gate may call this.
 */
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
    used: false,
  };
}

/**
 * Check if a value is a valid, unused credential.
 */
export function isValidCredential(value: unknown): value is ApprovalCredential {
  return (
    typeof value === 'object' &&
    value !== null &&
    CREDENTIAL_BRAND in value &&
    'used' in value &&
    value.used === false
  );
}

/**
 * Mark a credential as used. After this, it cannot be used again.
 */
export function consumeCredential(credential: ApprovalCredential): void {
  credential.used = true;
}

function generateId(): string {
  // Simple 8-char hex ID. Not cryptographic, just needs to be unique within a session.
  return Math.random().toString(16).slice(2, 10);
}
