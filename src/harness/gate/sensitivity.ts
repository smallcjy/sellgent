/**
 * 在“是否写入”之外判定写入的影响半径，确保宽松权限仍不能静默放行付款、删除、凭证或
 * 会话身份变更。这里只编码安全成本，不引入订单、库存等领域词汇。
 */

export type WriteSensitivity = 'ordinary' | 'sensitive';

/** 敏感原因会同时进入确认卡和审计日志。 */
export type SensitivityReason =
  | 'payment'
  | 'deletion'
  | 'credential'
  | 'session-identity';

export interface SensitivityVerdict {
  level: WriteSensitivity;
  /** 仅敏感写入存在。 */
  reason?: SensitivityReason;
  /** 触发分类的文本，供确认卡解释原因。 */
  matched?: string;
}

/** 无论目标为何都属敏感的动词；它们会改变浏览器代表的会话身份。 */
const SENSITIVE_VERBS: Record<string, SensitivityReason> = {
  auth: 'credential',
  credentials: 'credential',
  cookies: 'session-identity',
  storage: 'session-identity',
  state: 'session-identity',
};

/**
 * 按安全成本分类的中英文目标词。使用不区分大小写的子串匹配，只识别资金、删除和访问权，
 * 不承担领域对象定位。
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
 * 根据动词与目标身份判定敏感度。刻意不扫描写入值，避免把在备注中输入“delete”等内容
 * 误判为删除操作并稀释强确认信号。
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

  // 目标事实来自已解析标签；非裸 ref 的 selector 本身也可携带目标语义。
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

/** 返回可描述的目标参数；裸元素 ref 不携带敏感度语义。 */
function describableTarget(args: readonly string[]): string | undefined {
  const target = args[1];
  if (!target) return undefined;
  return /^@e\d+$/.test(target) ? undefined : target;
}

/** 为确认卡和审计日志生成稳定的人类可读原因。 */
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
