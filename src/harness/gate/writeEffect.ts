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
      kind: 'unsupported';
      reason:
        | 'unsupported_write_effect'
        | 'value_state_unavailable'
        | 'select_not_native_single'
        | 'select_requires_one_value'
        | 'checked_state_unavailable'
        | 'checked_state_mixed';
    };

/** Gate 探测得到、但绝不进入 Run State 的写前页面事实。 */
export type WriteEffectFacts = {
  valueBefore: Readback;
  stateBefore: StateReadback;
  ariaChecked?: string;
  nativeSingleSelect: boolean;
};

/**
 * 从写命令和写前页面事实建立效果意图。
 *
 * @remarks
 * value 动作必须同时知道 before 与确定的 after；select 还必须证明目标是原生单选。
 * unsupported 仍可在当前进程内执行，但进程中断后必须交给人工恢复。
 */
export function captureWriteEffect(
  command: readonly string[],
  facts: WriteEffectFacts,
): WriteEffectIntent {
  const verb = command[0];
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
