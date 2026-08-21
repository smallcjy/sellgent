import type { DurableAction, DurableRun } from './run.js';

/**
 * 返回完成时仍应成立的最小外部效果集合。
 *
 * @remarks
 * 同一页面、语义目标和状态维度上的后写覆盖前写；navigation 只保留最后一个 URL
 * 效果。失败或取消没有 expected-after，不属于 frontier。结果保持真实 dispatch 顺序，
 * 可同时用于实时验证与 witness 的精确绑定。
 */
export function completionEffectFrontier(run: DurableRun): DurableAction[] {
  const ordered = orderedVerifiedActions(run);
  const latest = new Map<string, DurableAction>();
  for (const action of ordered) latest.set(effectKey(action), action);
  const order = new Map(ordered.map((action, index) => [action.id, index]));
  return [...latest.values()].sort(
    (left, right) => (order.get(left.id) ?? 0) - (order.get(right.id) ?? 0),
  );
}

function orderedVerifiedActions(run: DurableRun): DurableAction[] {
  const byCall = new Map(
    Object.values(run.actions).map((action) => [
      `${action.round}:${action.toolCallId}`,
      action,
    ]),
  );
  const ordered: DurableAction[] = [];
  const seen = new Set<string>();
  for (const round of [...run.rounds].sort((left, right) => left.round - right.round)) {
    for (const call of round.response.toolCalls) {
      const action = byCall.get(`${round.round}:${call.id}`);
      if (!action || action.status !== 'verified') continue;
      ordered.push(action);
      seen.add(action.id);
    }
  }
  const dangling = Object.values(run.actions)
    .filter((action) => action.status === 'verified' && !seen.has(action.id))
    .sort((left, right) => left.round - right.round || left.id.localeCompare(right.id));
  return [...ordered, ...dangling];
}

function effectKey(action: DurableAction): string {
  if (action.reconciliation.kind === 'url_equals') return 'navigation:url';
  if (action.reconciliation.kind === 'capability_manifest') {
    return JSON.stringify([
      action.pageDigest,
      action.reconciliation.capabilityId,
      action.reconciliation.operationName,
      action.reconciliation.targetIds,
    ]);
  }
  if (!action.target || action.reconciliation.kind === 'unsupported') {
    // 不可验证效果不得互相覆盖，否则只检查最后一个会隐藏更早的 coverage 缺口。
    return `unsupported:${action.id}`;
  }
  const dimension = action.reconciliation.kind === 'checked_equals'
    ? 'checked'
    : action.reconciliation.kind === 'expanded_equals'
      ? 'expanded'
      : 'value';
  return JSON.stringify([
    action.pageDigest,
    action.target.role,
    action.target.name,
    action.target.column ?? null,
    dimension,
  ]);
}
