import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildTargetReviewPresentation, renderTargetReviewPresentation } from './targetReviewPresentation.js';

test('target review presentation includes every required safe field', () => {
  const presentation = buildTargetReviewPresentation({
    pageUrl: 'https://shop.example.test/products/42?email=secret@example.test#payment',
    action: 'click',
    target: 'Save changes',
  });
  assert.deepEqual(presentation, {
    pageState: 'https://shop.example.test',
    proposedAction: 'Click a control',
    why: 'Review the highlighted target before this browser action can proceed.',
    target: 'Save changes',
    expectedImpact: 'The control may change page state.',
    writeAuthorizationWarning: 'Target approval is separate from write authorization. The shared safety checks still apply.',
  });
  const rendered = renderTargetReviewPresentation(presentation);
  for (const label of ['Page state:', 'Proposed action:', 'Why:', 'Target:', 'Expected impact:', 'Write authorization warning:']) assert.match(rendered, new RegExp(label));
});

test('target review presentation fails safe for malformed URLs', () => {
  const presentation = buildTargetReviewPresentation({ pageUrl: 'not a URL', action: 'fill', target: 'Email address' });
  assert.equal(presentation.pageState, 'Unknown page');
  assert.equal(presentation.proposedAction, 'Fill a field');
});

test('target review presentation discloses neither sensitive URL parts nor sensitive target details', () => {
  const presentation = buildTargetReviewPresentation({
    pageUrl: 'https://user:password@shop.example.test/orders/123?email=secret@example.test&token=sentinel#card',
    action: 'fill',
    target: 'Password reset token',
  });
  const rendered = renderTargetReviewPresentation(presentation);
  assert.equal(presentation.pageState, 'https://shop.example.test');
  assert.equal(presentation.target, 'Sensitive target details are hidden.');
  for (const secret of ['user', 'password', 'orders', '123', 'secret@example.test', 'sentinel', 'card']) assert.doesNotMatch(rendered, new RegExp(secret));
});
