/**
 * The second axis of classification: how much this write can cost.
 *
 * `verbs.ts` answers "does this change anything". That was enough while every
 * write was confirmed the same way. Once the user can say "stop asking about
 * ordinary changes", something has to define *ordinary* — otherwise
 * `accept-writes` would let a payment through on the same footing as typing a
 * price, and the permission level would be a blunt on/off switch rather than the
 * blast-radius line PRODUCT.md describes.
 *
 * Three categories are sensitive, and they are the three PRODUCT.md names:
 * payment, deletion, credential-or-verification-code. Session identity is a
 * fourth, added because `cookies` / `state` / `auth` replace who the browser is
 * logged in as, which is the same blast radius as handing over a credential.
 *
 * Deliberately not here: order, inventory, shipping, or any other e-commerce
 * vocabulary. Those are domain knowledge, and PRODUCT.md keeps domain knowledge
 * out of the core. The words below are the ones that describe *cost*, not the
 * ones that describe a shop.
 *
 * The failure mode is silent in exactly the way the verb classifier's is: call
 * "Pay now" ordinary and, at `accept-writes`, it runs with nobody asked. Hence
 * the regression table in `samples/gate/sensitivity.samples.ts`.
 */

export type WriteSensitivity = 'ordinary' | 'sensitive';

/** Why a write is sensitive. Shown on the card and recorded in the audit log. */
export type SensitivityReason =
  | 'payment'
  | 'deletion'
  | 'credential'
  | 'session-identity';

export interface SensitivityVerdict {
  level: WriteSensitivity;
  /** Present only when sensitive. */
  reason?: SensitivityReason;
  /** The text that matched, so the card can say what tripped it. */
  matched?: string;
}

/**
 * Verbs that are sensitive whatever they point at.
 *
 * These do not edit a page, they change who the browser is. A saved auth state
 * loaded over the current one is not an edit — it is a different account.
 */
const SENSITIVE_VERBS: Record<string, SensitivityReason> = {
  auth: 'credential',
  credentials: 'credential',
  cookies: 'session-identity',
  storage: 'session-identity',
  state: 'session-identity',
};

/**
 * Words that mark a target as sensitive, by category.
 *
 * Both English and Chinese: the pages this runs against are whatever the user's
 * back office is written in, and a list that only covers English would call
 * 「删除」 ordinary. This is not the old `locator.ts` word table — that one
 * encoded *how to find* domain objects, which is domain logic. These encode
 * *what costs money or access*, which is the blast-radius line itself.
 *
 * Matched case-insensitively as substrings, so "Pay now" and "支付订单" both hit.
 */
const SENSITIVE_WORDS: ReadonlyArray<readonly [SensitivityReason, readonly string[]]> = [
  [
    'payment',
    [
      'pay ', 'pay now', 'payment', 'checkout', 'purchase', 'place order',
      'charge', 'refund', 'transfer', 'withdraw', 'payout',
      '支付', '付款', '结算', '下单', '退款', '转账', '提现', '充值',
    ],
  ],
  [
    'deletion',
    [
      'delete', 'remove', 'destroy', 'erase', 'discard', 'deactivate',
      'permanently',
      '删除', '移除', '销毁', '清空', '注销', '永久',
    ],
  ],
  [
    'credential',
    [
      'password', 'passwd', 'passcode', 'cvv', 'cvc', 'card number',
      'verification code', 'security code', 'one-time', 'otp', '2fa', 'mfa',
      'api key', 'secret', 'private key',
      '密码', '验证码', '卡号', '密钥', '口令',
    ],
  ],
];

/**
 * Classify one write.
 *
 * `targetLabel` is the target's accessible name when the gate could resolve it
 * from a snapshot — "Price", "Delete product", "Card number". It is the strongest
 * signal available, because for a `click` the argv holds nothing but `@e7`.
 *
 * The value being written is deliberately **not** matched. Typing the word
 * "delete" into a note field is not a deletion, and treating it as one would
 * train the user to dismiss strong confirmations.
 */
export function classifySensitivity(input: {
  verb: string;
  args: readonly string[];
  targetLabel?: string;
}): SensitivityVerdict {
  const verbReason = SENSITIVE_VERBS[input.verb];
  if (verbReason) {
    return { level: 'sensitive', reason: verbReason, matched: input.verb };
  }

  // What the write points at: the resolved label, plus the target argument
  // itself when it carries words rather than a bare `@eN` ref — a selector like
  // `text=Delete` or `button:has-text("Pay now")` names its own target.
  const haystack = [input.targetLabel, describableTarget(input.args)]
    .filter((s): s is string => typeof s === 'string' && s.trim() !== '')
    .join(' ')
    .toLowerCase();

  if (!haystack) return { level: 'ordinary' };

  for (const [reason, words] of SENSITIVE_WORDS) {
    for (const word of words) {
      if (haystack.includes(word)) {
        return { level: 'sensitive', reason, matched: word.trim() };
      }
    }
  }

  return { level: 'ordinary' };
}

/** The target argument, unless it is an opaque element ref. */
function describableTarget(args: readonly string[]): string | undefined {
  const target = args[1];
  if (!target) return undefined;
  return /^@e\d+$/.test(target) ? undefined : target;
}

/** One line for the card and the audit log. */
export function describeSensitivity(reason: SensitivityReason): string {
  switch (reason) {
    case 'payment':
      return 'this moves money';
    case 'deletion':
      return 'this deletes something';
    case 'credential':
      return 'this enters a credential or verification code';
    case 'session-identity':
      return 'this changes which account the browser is signed in as';
  }
}
