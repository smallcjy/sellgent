export type TargetReviewAction = 'click' | 'fill';

/**
 * Safe, user-facing context for deciding whether the highlighted target is correct.
 * This deliberately has no write-gate or policy authority.
 */
export type TargetReviewPresentation = Readonly<{
  pageState: string;
  proposedAction: string;
  why: string;
  target: string;
  expectedImpact: string;
  writeAuthorizationWarning: string;
}>;

export function buildTargetReviewPresentation(input: Readonly<{
  pageUrl: string;
  action: TargetReviewAction;
  target: string;
}>): TargetReviewPresentation {
  return {
    pageState: safePageState(input.pageUrl),
    proposedAction: input.action === 'fill' ? 'Fill a field' : 'Click a control',
    why: 'Review the highlighted target before this browser action can proceed.',
    target: safeTarget(input.target),
    expectedImpact: input.action === 'fill'
      ? 'The field value will change.'
      : 'The control may change page state.',
    writeAuthorizationWarning: 'Target approval is separate from write authorization. The shared safety checks still apply.',
  };
}

export function renderTargetReviewPresentation(presentation: TargetReviewPresentation): string {
  return [
    'TARGET REVIEW — WAITING FOR YOUR DECISION',
    `Page state: ${presentation.pageState}`,
    `Proposed action: ${presentation.proposedAction}`,
    `Why: ${presentation.why}`,
    `Target: ${presentation.target}`,
    `Expected impact: ${presentation.expectedImpact}`,
    `Write authorization warning: ${presentation.writeAuthorizationWarning}`,
  ].join('\n');
}

function safePageState(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.origin === 'null' ? 'Unknown page' : parsed.origin;
  } catch {
    return 'Unknown page';
  }
}

function safeTarget(target: string): string {
  return /(?:token|password|passcode|secret|otp|credential|api.?key|authorization)/i.test(target)
    ? 'Sensitive target details are hidden.'
    : target || 'Unknown element';
}
