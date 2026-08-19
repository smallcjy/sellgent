import type { StateReadback } from './readback.js';

/** Gate 在写前从实时页面建立、仍可携带明文值的效果意图。 */
export type WriteEffectIntent =
  | { kind: 'fill_value'; expectedAfter: unknown }
  | {
      kind: 'checked_equals';
      expectedBefore: boolean;
      expectedAfter: boolean;
    }
  | {
      kind: 'unsupported';
      reason:
        | 'unsupported_write_effect'
        | 'checked_state_unavailable'
        | 'checked_state_mixed';
    };

/**
 * 从写命令和写前页面事实建立效果意图。
 *
 * @remarks
 * `check`/`uncheck` 只有在 checked 状态可读且不是 mixed 时才能形成可恢复契约；
 * unsupported 仍可在当前进程内执行，但进程中断后必须交给人工恢复。
 */
export function captureWriteEffect(
  command: readonly string[],
  expectedValue: unknown,
  stateBefore: StateReadback,
  ariaChecked: string | undefined,
): WriteEffectIntent {
  const verb = command[0];
  if (verb === 'fill' && expectedValue !== undefined) {
    return { kind: 'fill_value', expectedAfter: expectedValue };
  }
  if (verb !== 'check' && verb !== 'uncheck') {
    return { kind: 'unsupported', reason: 'unsupported_write_effect' };
  }
  if (ariaChecked?.trim().toLowerCase() === 'mixed') {
    return { kind: 'unsupported', reason: 'checked_state_mixed' };
  }
  const checked = stateBefore.state?.checked;
  if (!stateBefore.attempted || typeof checked !== 'boolean') {
    return { kind: 'unsupported', reason: 'checked_state_unavailable' };
  }
  return {
    kind: 'checked_equals',
    expectedBefore: checked,
    expectedAfter: verb === 'check',
  };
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
