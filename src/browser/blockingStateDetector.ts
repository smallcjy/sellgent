import type { SnapshotNode } from '../platform/browserDriver.js';

export type BlockingReason =
  | 'login_required'
  | 'captcha'
  | 'two_factor'
  | 'session_expired'
  | 'security_check';

export type UncertainBlockingReason =
  | 'observation_failed'
  | 'conflicting_signals'
  | 'unknown_security_page';

export interface PageObservation {
  complete: boolean;
  url?: string;
  origin?: string;
  title?: string;
  /** Compatible with the existing accessibility snapshot representation. */
  refs: Readonly<Record<string, SnapshotNode>>;
  /** Semantic labels supplied by the observer; values and DOM source are excluded. */
  text?: readonly string[];
}

export interface BlockingReport {
  requiresHuman: boolean;
  reason?: BlockingReason;
}

export type EvidenceKind =
  | 'login_url'
  | 'password_input'
  | 'captcha_signal'
  | 'two_factor_signal'
  | 'session_expired_signal'
  | 'security_check_signal'
  | 'normal_http_page'
  | 'interactive_content';

export interface RedactedEvidence {
  signal: EvidenceKind;
}

export interface SafeEvidence {
  signal: 'normal_http_page' | 'interactive_content';
}

export type BlockingAssessment =
  | { kind: 'clear'; evidence: SafeEvidence[] }
  | { kind: 'blocked'; reason: BlockingReason; evidence: RedactedEvidence[] }
  | { kind: 'uncertain'; reason: UncertainBlockingReason };

const loginUrl = /(?:^|[/?#=_-])(login|log-in|sign-in|signin|authenticate)(?:$|[/?#=_-])/i;
const captcha = /captcha|recaptcha|hcaptcha|turnstile|sitekey/i;
const twoFactor = /two[-\s]?factor|\b(?:otp|mfa)\b|one[-\s]?time(?:\s+passcode|\s+code)?|security\s*code/i;
const expired = /session\s+(?:has\s+)?expired|sign\s+in\s+again|log\s+in\s+again/i;
const knownSecurity = /security\s+(?:check|verification|verify)|verify\s+(?:your\s+)?identity/i;
const ambiguousSecurity = /\b(?:challenge|security)\b/i;
const interactiveRoles = new Set(['button', 'link', 'textbox', 'combobox', 'checkbox', 'radio', 'tab']);

export function assessBlocking(
  page: PageObservation,
  llmReport?: BlockingReport,
): BlockingAssessment {
  if (!page.complete) return { kind: 'uncertain', reason: 'observation_failed' };

  const semantics = pageSemantics(page);
  const matches = collectBlockedSignals(page, semantics);
  const reasons = new Set(matches.map((match) => match.reason));

  if (reasons.size > 1) return { kind: 'uncertain', reason: 'conflicting_signals' };
  if (matches.length > 0) {
    return { kind: 'blocked', reason: matches[0].reason, evidence: matches.map(({ signal }) => ({ signal })) };
  }
  if (ambiguousSecurity.test(semantics)) return { kind: 'uncertain', reason: 'unknown_security_page' };
  if (llmReport?.requiresHuman) {
    return { kind: 'blocked', reason: llmReport.reason ?? 'security_check', evidence: [] };
  }

  const evidence = trustedNormalEvidence(page);
  return evidence.length === 2
    ? { kind: 'clear', evidence }
    : { kind: 'uncertain', reason: 'unknown_security_page' };
}

function collectBlockedSignals(page: PageObservation, semantics: string): Array<{ reason: BlockingReason; signal: EvidenceKind }> {
  const matches: Array<{ reason: BlockingReason; signal: EvidenceKind }> = [];
  const nodes = Object.values(page.refs);
  if (loginUrl.test(page.url ?? '')) matches.push({ reason: 'login_required', signal: 'login_url' });
  if (nodes.some((node) => node.role.toLowerCase() === 'textbox' && /password/i.test(node.name ?? ''))) {
    matches.push({ reason: 'login_required', signal: 'password_input' });
  }
  if (captcha.test(semantics)) matches.push({ reason: 'captcha', signal: 'captcha_signal' });
  if (twoFactor.test(semantics)) matches.push({ reason: 'two_factor', signal: 'two_factor_signal' });
  if (expired.test(semantics)) matches.push({ reason: 'session_expired', signal: 'session_expired_signal' });
  if (knownSecurity.test(semantics)) matches.push({ reason: 'security_check', signal: 'security_check_signal' });
  return matches;
}

function trustedNormalEvidence(page: PageObservation): SafeEvidence[] {
  const hasHttpIdentity = /^https?:\/\//i.test(page.url ?? page.origin ?? '');
  const hasInteractiveContent = Object.values(page.refs).some((node) => interactiveRoles.has(node.role.toLowerCase()));
  return hasHttpIdentity && hasInteractiveContent
    ? [{ signal: 'normal_http_page' }, { signal: 'interactive_content' }]
    : [];
}

function pageSemantics(page: PageObservation): string {
  return [page.url, page.title, ...(page.text ?? []), ...Object.values(page.refs).flatMap((node) => [node.role, node.name])]
    .filter((value): value is string => typeof value === 'string')
    .join(' ');
}
