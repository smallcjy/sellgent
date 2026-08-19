import type { Readback, StateReadback } from './readback.js';

/** Gate 在写前从实时页面建立、仍可携带明文值的效果意图。 */
export type WriteEffectIntent =
  | {
      kind: 'value_equals';
      expectedBefore: unknown;
      expectedAfter: unknown;
    }
  | {
      kind: 'checked_equals';
      expectedBefore: boolean;
      expectedAfter: boolean;
    }
  | {
      kind: 'expanded_equals';
      expectedBefore: boolean;
      expectedAfter: boolean;
    }
  | {
      kind: 'url_equals';
      expectedBefore: string;
      expectedAfter: string;
    }
  | {
      kind: 'unsupported';
      reason:
        | 'unsupported_write_effect'
        | 'value_state_unavailable'
        | 'select_not_native_single'
        | 'select_requires_one_value'
        | 'checked_state_unavailable'
        | 'checked_state_mixed'
        | 'click_target_not_unique'
        | 'click_postcondition_unavailable'
        | 'click_postcondition_ambiguous'
        | 'navigation_not_deterministic';
    };

/** link click 的实时 DOM 事实；只在 Gate 内存中存在。 */
export type ClickNavigationFacts = {
  currentUrl: string;
  href: string;
  browsingTarget: string;
};

/** Gate 探测得到、但绝不进入 Run State 的写前页面事实。 */
export type WriteEffectFacts = {
  valueBefore: Readback;
  stateBefore: StateReadback;
  ariaChecked?: string;
  nativeSingleSelect: boolean;
  /** 当前 ref 的语义身份在页面上唯一，且仍与计划时绑定一致。 */
  clickTargetBound: boolean;
  navigation?: ClickNavigationFacts;
};

/**
 * 从写命令和写前页面事实建立效果意图。
 *
 * @remarks
 * value 动作必须同时知道 before 与确定的 after；select 还必须证明目标是原生单选。
 * click 只接受唯一目标上的布尔 expanded toggle，或当前 tab 中确定 href 的导航。
 * unsupported 仍可在当前进程内执行，但进程中断后必须交给人工恢复。
 */
export function captureWriteEffect(
  command: readonly string[],
  facts: WriteEffectFacts,
): WriteEffectIntent {
  const verb = command[0];
  if (verb === 'click') return captureClickEffect(facts);
  if (verb === 'fill' || verb === 'clear' || verb === 'select') {
    if (!facts.valueBefore.attempted) {
      return { kind: 'unsupported', reason: 'value_state_unavailable' };
    }
    if (verb === 'select') {
      if (command.length !== 3) {
        return { kind: 'unsupported', reason: 'select_requires_one_value' };
      }
      if (!facts.nativeSingleSelect) {
        return { kind: 'unsupported', reason: 'select_not_native_single' };
      }
    }
    const expectedAfter = verb === 'clear' ? '' : command[2];
    if (expectedAfter === undefined) {
      return { kind: 'unsupported', reason: 'unsupported_write_effect' };
    }
    return {
      kind: 'value_equals',
      expectedBefore: facts.valueBefore.value,
      expectedAfter,
    };
  }
  if (verb !== 'check' && verb !== 'uncheck') {
    return { kind: 'unsupported', reason: 'unsupported_write_effect' };
  }
  if (facts.ariaChecked?.trim().toLowerCase() === 'mixed') {
    return { kind: 'unsupported', reason: 'checked_state_mixed' };
  }
  const checked = facts.stateBefore.state?.checked;
  if (!facts.stateBefore.attempted || typeof checked !== 'boolean') {
    return { kind: 'unsupported', reason: 'checked_state_unavailable' };
  }
  return {
    kind: 'checked_equals',
    expectedBefore: checked,
    expectedAfter: verb === 'check',
  };
}

/**
 * 验证审批后、dispatch 前的 click 目标和后置状态契约仍与确认时一致。
 *
 * @returns undefined 表示可进入 dispatch；字符串表示必须零写入停止。
 */
export function validateClickPrecondition(
  effect: WriteEffectIntent,
  facts: WriteEffectFacts,
): string | undefined {
  if (effect.kind !== 'expanded_equals' && effect.kind !== 'url_equals') {
    return undefined;
  }
  const current = captureClickEffect(facts);
  if (!sameClickEffect(effect, current)) {
    return 'The click target or its expected postcondition changed after approval. Nothing was written.';
  }
  return undefined;
}

/**
 * 验证审批后、dispatch 前的值仍等于获批时的 expected-before。
 *
 * @returns undefined 表示可进入 dispatch；字符串表示必须零写入停止。
 */
export function validateValuePrecondition(
  effect: WriteEffectIntent,
  value: Readback,
): string | undefined {
  if (effect.kind !== 'value_equals') return undefined;
  if (!value.attempted) {
    return 'The field value could not be re-read after approval. Nothing was written.';
  }
  if (normalizeValue(value.value) !== normalizeValue(effect.expectedBefore)) {
    return 'The field value changed after approval. Nothing was written.';
  }
  return undefined;
}

/**
 * 验证审批后、dispatch 前的 checkbox 状态仍与获批意图一致。
 *
 * @returns undefined 表示可进入 dispatch；字符串表示必须零写入停止。
 */
export function validateCheckedPrecondition(
  effect: WriteEffectIntent,
  state: StateReadback,
  ariaChecked: string | undefined,
): string | undefined {
  if (effect.kind !== 'checked_equals') return undefined;
  if (ariaChecked?.trim().toLowerCase() === 'mixed') {
    return 'The checkbox entered a mixed state after approval. Nothing was written.';
  }
  if (!state.attempted || typeof state.state?.checked !== 'boolean') {
    return 'The checkbox state could not be re-read after approval. Nothing was written.';
  }
  if (state.state.checked !== effect.expectedBefore) {
    return 'The checkbox state changed after approval. Nothing was written.';
  }
  return undefined;
}

/** 将公开的 clear 语义适配为 agent-browser 实际提供的空字符串 fill。 */
export function executableWriteCommand(command: readonly string[]): readonly string[] {
  return command[0] === 'clear' && command[1]
    ? ['fill', command[1], '']
    : command;
}

function normalizeValue(value: unknown): string {
  return value === null || value === undefined ? '' : String(value).trim();
}

function captureClickEffect(facts: WriteEffectFacts): WriteEffectIntent {
  if (!facts.clickTargetBound) {
    return { kind: 'unsupported', reason: 'click_target_not_unique' };
  }

  const expanded = facts.stateBefore.state?.expanded;
  if (facts.navigation && typeof expanded === 'boolean') {
    return { kind: 'unsupported', reason: 'click_postcondition_ambiguous' };
  }
  if (typeof expanded === 'boolean') {
    return {
      kind: 'expanded_equals',
      expectedBefore: expanded,
      expectedAfter: !expanded,
    };
  }
  if (!facts.navigation) {
    return { kind: 'unsupported', reason: 'click_postcondition_unavailable' };
  }
  return captureNavigationEffect(facts.navigation);
}

function captureNavigationEffect(facts: ClickNavigationFacts): WriteEffectIntent {
  const browsingTarget = facts.browsingTarget.trim().toLowerCase();
  if (browsingTarget !== '' && browsingTarget !== '_self') {
    return { kind: 'unsupported', reason: 'navigation_not_deterministic' };
  }

  try {
    const currentUrl = facts.currentUrl.trim();
    const before = new URL(currentUrl);
    const after = new URL(facts.href, before);
    const supportedProtocol = (url: URL) => url.protocol === 'http:' || url.protocol === 'https:';
    if (!facts.href.trim() || !supportedProtocol(before) || !supportedProtocol(after)) {
      return { kind: 'unsupported', reason: 'navigation_not_deterministic' };
    }
    if (before.href === after.href) {
      return { kind: 'unsupported', reason: 'navigation_not_deterministic' };
    }
    return {
      kind: 'url_equals',
      // 保留 Perception 实际返回的 dispatch URL，使它与 Action.pageDigest 同源；
      // URL 对象只负责验证协议和规范化目标地址。
      expectedBefore: currentUrl,
      expectedAfter: after.href,
    };
  } catch {
    return { kind: 'unsupported', reason: 'navigation_not_deterministic' };
  }
}

function sameClickEffect(
  expected: Extract<WriteEffectIntent, { kind: 'expanded_equals' | 'url_equals' }>,
  observed: WriteEffectIntent,
): boolean {
  return observed.kind === expected.kind
    && observed.expectedBefore === expected.expectedBefore
    && observed.expectedAfter === expected.expectedAfter;
}
