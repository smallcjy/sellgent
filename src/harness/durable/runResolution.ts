/** 已知外部条件使任务无法继续时的稳定原因。 */
export type DurableBlockedCode =
  | 'model_reported_external_blocker'
  | 'template_unavailable'
  | 'run_unavailable'
  | 'incompatible_recovery'
  | 'recovery_policy';

/** Kernel 自身未能完成任务时的稳定失败原因。 */
export type DurableFailureCode =
  | 'max_rounds'
  | 'context_budget'
  | 'active_time_budget'
  | 'provider_token_budget'
  | 'provider_usage_unavailable'
  | 'money_budget'
  | 'browser_command_interrupted'
  | 'no_progress'
  | 'livelock'
  | 'internal_error';

/**
 * Run 的终止结论；与 active/terminal 生命周期正交。
 *
 * @remarks
 * `responded` 只表示模型用语义文本结束当前用户回合，不声明任务成功。
 * `blocked` 只表示已知外部障碍；`failed` 只表示 Kernel 失败；`cancelled` 只表示
 * 没有未决副作用的用户取消。任何可能已经执行但尚未收敛的写入都必须使用
 * `outcome_unknown`，并绑定至少一个稳定 Action ID。
 */
export type DurableRunResolution =
  | { kind: 'responded'; summary: string }
  | { kind: 'succeeded'; summary?: string }
  | { kind: 'blocked'; code: DurableBlockedCode; summary: string }
  | {
      kind: 'outcome_unknown';
      code: 'unreconciled_side_effect';
      summary: string;
      actionIds: [string, ...string[]];
    }
  | { kind: 'failed'; code: DurableFailureCode; summary: string }
  | { kind: 'cancelled'; code: 'user_cancelled'; summary: string };

const kernelOutcomeUnknownBrand: unique symbol = Symbol('KernelOutcomeUnknownResolution');

/**
 * 只有 Kernel reconciliation 路径能交给 RunStore 的未知结果。
 *
 * @remarks 品牌不会序列化；持久层保存的是 {@link DurableRunResolution}，并再次校验
 * Action ID 集合。模型 Action Plan 只携带 completion 候选，无法构造该输入。
 */
export type KernelOutcomeUnknownResolution = Extract<
  DurableRunResolution,
  { kind: 'outcome_unknown' }
> & { readonly [kernelOutcomeUnknownBrand]: true };

/**
 * 非 Completion 路径可提交的可信终态输入。
 *
 * @remarks `responded` 与 `succeeded` 被故意排除；前者只能随零工具模型 checkpoint
 * 原子形成，后者只能由 Completion Permit 的原子决议产生。未知结果额外要求 Kernel 品牌。
 */
export type KernelTerminalResolution =
  | Exclude<DurableRunResolution, { kind: 'outcome_unknown' | 'responded' | 'succeeded' }>
  | KernelOutcomeUnknownResolution;

/** RunStore 用该检查拒绝未经过 Kernel reconciliation factory 的未知结果。 */
export function isKernelOutcomeUnknownResolution(
  value: unknown,
): value is KernelOutcomeUnknownResolution {
  return Boolean(
    value
    && typeof value === 'object'
    && (value as { [kernelOutcomeUnknownBrand]?: unknown })[kernelOutcomeUnknownBrand] === true,
  );
}

/**
 * 为无法对账的副作用签发 Kernel-only 终态输入。
 *
 * @param actionIds - 至少一个可能已经执行的稳定 Action ID。
 * @param summary - 不含敏感值的用户可读说明。
 * @returns 去重并排序后的未知结果。
 */
export function outcomeUnknownResolution(
  actionIds: readonly string[],
  summary: string,
): KernelOutcomeUnknownResolution {
  const normalized = [...new Set(actionIds.map((id) => id.trim()).filter(Boolean))].sort();
  if (normalized.length === 0) {
    throw new Error('OUTCOME_UNKNOWN requires at least one unresolved Action ID.');
  }
  const actionIdsTuple = normalized as [string, ...string[]];
  return {
    kind: 'outcome_unknown',
    code: 'unreconciled_side_effect',
    summary,
    actionIds: actionIdsTuple,
    [kernelOutcomeUnknownBrand]: true,
  };
}
