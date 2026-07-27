import { randomUUID } from 'node:crypto';
import type { OperationLog } from '../logging/operationLog.js';
import type { BrowserCommandContext, BrowserDriver, BrowserTargetIdentity } from '../platform/browserDriver.js';

export type TargetReviewDecision = 'approve' | 'reject' | 'cancel' | { kind: 'correction'; text: string };

export interface TargetReviewRequest {
  actionId: string;
  sessionId: string;
  browserGeneration: number;
  target: BrowserTargetIdentity;
  decide: () => Promise<TargetReviewDecision>;
  context: BrowserCommandContext;
}

export type TargetReviewGrant = Readonly<{
  targetReviewId: string;
  actionId: string;
  sessionId: string;
  browserGeneration: number;
  observationId: string;
  documentGeneration: string;
  nodeIdentity: string;
  targetToken: string;
  semanticFingerprint: string;
  pageDigest: string;
}>;

export type TargetReviewResult =
  | { status: 'approved'; grant: TargetReviewGrant }
  | { status: 'rejected' | 'cancelled' | 'stale'; reason: string }
  | { status: 'corrected'; correction: string };

/**
 * The target approval is deliberately independent from the shared write gate.
 * It is a one-shot identity grant and never carries risk or policy authority.
 */
export class TargetReviewCoordinator {
  private readonly consumed = new Set<string>();

  constructor(private readonly driver: BrowserDriver, private readonly log?: Pick<OperationLog, 'append'>) {}

  async review(request: TargetReviewRequest): Promise<TargetReviewResult> {
    const targetReviewId = randomUUID();
    let outcome: TargetReviewResult;
    let handle: Awaited<ReturnType<BrowserDriver['highlightTarget']>>;
    try {
      handle = await this.driver.highlightTarget(request.target, request.context);
    } catch {
      outcome = { status: 'stale', reason: 'target_highlight_failed' };
      return this.audited(request, targetReviewId, outcome);
    }

    let decision: TargetReviewDecision = 'reject';
    try {
      decision = await request.decide();
    } catch {
      decision = 'reject';
    }
    const clear = await this.driver.clearHighlight(handle, request.context).catch(() => 'stale' as const);
    if (clear !== 'cleared') outcome = { status: 'stale', reason: 'target_highlight_clear_failed' };
    else if (decision === 'cancel') outcome = { status: 'cancelled', reason: 'target_review_cancelled' };
    else if (typeof decision === 'object' && decision.kind === 'correction') outcome = { status: 'corrected', correction: decision.text };
    else if (decision !== 'approve') outcome = { status: 'rejected', reason: 'target_review_rejected' };
    else outcome = { status: 'approved', grant: bind(request, targetReviewId) };
    return this.audited(request, targetReviewId, outcome);
  }

  private async audited(request: TargetReviewRequest, targetReviewId: string, outcome: TargetReviewResult): Promise<TargetReviewResult> {
    try {
      await this.log?.append({
        recordType: 'skill_authoring', timestamp: new Date().toISOString(), eventId: randomUUID(), targetReviewId,
        authoringId: `action:${request.actionId}`, actionId: request.actionId, actor: 'user',
        event: outcome.status === 'approved' ? 'target_approved' : outcome.status === 'rejected' ? 'target_rejected' : outcome.status === 'corrected' ? 'target_rejected' : 'target_stale',
        ...(outcome.status === 'approved' ? { safeSummary: { pageDigest: request.target.pageDigest } } : { reason: 'reason' in outcome ? outcome.reason : 'target_review_corrected' }),
      });
    } catch {
      return { status: 'stale', reason: 'target_review_audit_append_failed' };
    }
    return outcome;
  }

  consumeIfExactMatch(grant: TargetReviewGrant, current: Omit<TargetReviewGrant, 'actionId' | 'targetReviewId'> & { actionId?: string; targetReviewId?: string }): boolean {
    const key = grantKey(grant);
    if (this.consumed.has(key)) return false;
    if ((current.actionId ?? grant.actionId) !== grant.actionId
      || current.sessionId !== grant.sessionId
      || current.browserGeneration !== grant.browserGeneration
      || current.documentGeneration !== grant.documentGeneration
      || current.nodeIdentity !== grant.nodeIdentity
      || current.semanticFingerprint !== grant.semanticFingerprint
      || current.pageDigest !== grant.pageDigest) return false;
    this.consumed.add(key);
    return true;
  }
}

function bind(request: TargetReviewRequest, targetReviewId: string): TargetReviewGrant {
  return { targetReviewId, actionId: request.actionId, sessionId: request.sessionId, browserGeneration: request.browserGeneration, ...request.target };
}
function grantKey(grant: TargetReviewGrant): string { return `${grant.actionId}:${grant.sessionId}:${grant.observationId}:${grant.targetToken}`; }
