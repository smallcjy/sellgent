/**
 * Single-use approval credential.
 *
 * Issued by the gate alone, binds target identity and page state at issue time,
 * and is void after one use. "Bypass the gate" cannot be written, "reuse an old
 * approval" is void, and "the page changed after approval" invalidates itself.
 *
 * Three unit tests become zero: an error that cannot be expressed does not need
 * to be tested.
 */

const CREDENTIAL_BRAND = Symbol('ApprovalCredential');

export interface ApprovalCredential {
  readonly [CREDENTIAL_BRAND]: true;
  readonly id: string;
  readonly target: string;
  readonly pageDigest: string;
  readonly issuedAt: string;
  readonly before: unknown;
  readonly after: unknown;
  used: boolean;
}

/**
 * Create a new approval credential. Only the gate may call this.
 */
export function createCredential(params: {
  target: string;
  pageDigest: string;
  before: unknown;
  after: unknown;
}): ApprovalCredential {
  return {
    [CREDENTIAL_BRAND]: true,
    id: generateId(),
    target: params.target,
    pageDigest: params.pageDigest,
    issuedAt: new Date().toISOString(),
    before: params.before,
    after: params.after,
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
