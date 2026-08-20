import {
  exhaustedRunBudget,
  RunBudgetExceededError,
  RunCheckpointError,
  type DurableRun,
  type DurableRunBudgetLimits,
  type RunBudgetCharge,
} from './run.js';

/**
 * @internal
 * @module run-budget
 *
 * Purpose: Own deterministic Durable Run budget construction, charging, and validation.
 * Architecture: Pure Run-domain logic shared by checkpoint transitions and snapshot recovery.
 * Dependencies: Durable Run types and checkpoint error types only.
 * Consumers: SQLite Run persistence and Run snapshot normalization.
 * Maintainer notes: Charges must remain checkpoint-based and preserve current error text.
 * Modification scenarios: Change this module when adding a frozen limit or provider usage field.
 * Performance considerations: Every operation is constant time except validation of usage fields.
 * Known limitations: Monetary accounting requires explicit frozen pricing.
 */

/**
 * Returns the zeroed usage ledger assigned to a newly created or legacy Run.
 *
 * @returns A fresh mutable usage ledger with every counter set to zero.
 */
export function emptyRunBudgetUsage(): DurableRun['budget']['usage'] {
  return {
    activeTimeMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    providerTokens: 0,
    moneyMicrosUsd: 0,
    unmeteredModelCalls: 0,
  };
}

/**
 * Clones frozen budget limits before attaching them to mutable Run state.
 *
 * @param limits - Budget limits frozen when the Run is created.
 * @returns A detached copy that can be stored in mutable Run state.
 */
export function cloneRunBudgetLimits(limits: DurableRunBudgetLimits): DurableRunBudgetLimits {
  return JSON.parse(JSON.stringify(limits)) as DurableRunBudgetLimits;
}

/**
 * Applies one committed checkpoint charge to a Run budget ledger.
 *
 * @param run - Mutable Durable Run receiving the charge.
 * @param charge - Active time and optional provider usage committed by the checkpoint.
 * @returns Nothing; the Run ledger is updated in place.
 */
export function applyRunBudgetCharge(run: DurableRun, charge: RunBudgetCharge): void {
  const activeTimeMs = charge.activeTimeMs ?? 0;
  if (!Number.isSafeInteger(activeTimeMs) || activeTimeMs < 0) {
    throw budgetTransitionError(run, 'budget charge has invalid active time');
  }
  const nextActiveTimeMs = run.budget.usage.activeTimeMs + activeTimeMs;
  if (!Number.isSafeInteger(nextActiveTimeMs)) {
    throw budgetTransitionError(run, 'active-time usage overflowed its durable counter');
  }
  run.budget.usage.activeTimeMs = nextActiveTimeMs;
  if (charge.providerUsage === null) {
    run.budget.usage.unmeteredModelCalls++;
    return;
  }
  const usage = charge.providerUsage;
  if (!usage) return;
  if (
    !Number.isSafeInteger(usage.inputTokens)
    || usage.inputTokens < 0
    || !Number.isSafeInteger(usage.outputTokens)
    || usage.outputTokens < 0
    || !Number.isSafeInteger(usage.totalTokens)
    || usage.inputTokens > usage.totalTokens - usage.outputTokens
  ) throw budgetTransitionError(run, 'provider returned invalid token usage');
  const inputTokens = run.budget.usage.inputTokens + usage.inputTokens;
  const outputTokens = run.budget.usage.outputTokens + usage.outputTokens;
  const providerTokens = run.budget.usage.providerTokens + usage.totalTokens;
  if (![inputTokens, outputTokens, providerTokens].every(Number.isSafeInteger)) {
    throw budgetTransitionError(run, 'provider-token usage overflowed its durable counter');
  }
  run.budget.usage.inputTokens = inputTokens;
  run.budget.usage.outputTokens = outputTokens;
  run.budget.usage.providerTokens = providerTokens;
  const pricing = run.budget.limits.pricing;
  if (pricing) {
    const moneyMicrosUsd = run.budget.usage.moneyMicrosUsd + (
      usage.inputTokens * pricing.inputUsdPerMillionTokens
      + usage.outputTokens * pricing.outputUsdPerMillionTokens
    );
    if (!Number.isFinite(moneyMicrosUsd)) {
      throw budgetTransitionError(run, 'money usage overflowed its durable counter');
    }
    run.budget.usage.moneyMicrosUsd = moneyMicrosUsd;
  }
}

/**
 * Rejects the next external call when the frozen Run budget is exhausted.
 *
 * @param run - Durable Run checked immediately before an external call.
 * @returns Nothing when at least one budget dimension remains available.
 * @throws {@link RunBudgetExceededError} When a hard limit is exhausted or unmetered.
 */
export function assertRunBudgetAvailable(run: DurableRun): void {
  const exhausted = exhaustedRunBudget(run);
  if (exhausted) throw new RunBudgetExceededError(exhausted.code, exhausted.summary);
}

/**
 * Validates the persisted shape and numeric constraints of a Run budget.
 *
 * @param run - Durable Run whose budget is being checked.
 * @returns A stable problem description, or `undefined` when the budget is valid.
 */
export function durableRunBudgetProblem(run: DurableRun): string | undefined {
  const budget = run.budget;
  if (!budget || typeof budget !== 'object') return 'is missing';
  const { limits, usage } = budget;
  if (
    !Number.isSafeInteger(limits.activeTimeMs)
    || limits.activeTimeMs <= 0
    || !Number.isSafeInteger(limits.providerTokens)
    || limits.providerTokens <= 0
  ) return 'limits must be positive integers';
  if ((limits.moneyMicrosUsd === undefined) !== (limits.pricing === undefined)) {
    return 'money limit and explicit pricing must be configured together';
  }
  if (
    limits.moneyMicrosUsd !== undefined
    && (!Number.isFinite(limits.moneyMicrosUsd) || limits.moneyMicrosUsd <= 0)
  ) return 'money limit must be positive';
  if (
    limits.pricing
    && (
      !Number.isFinite(limits.pricing.inputUsdPerMillionTokens)
      || limits.pricing.inputUsdPerMillionTokens < 0
      || !Number.isFinite(limits.pricing.outputUsdPerMillionTokens)
      || limits.pricing.outputUsdPerMillionTokens < 0
    )
  ) return 'pricing must be explicit non-negative numbers';
  for (const [name, value] of Object.entries(usage)) {
    if (!Number.isFinite(value) || value < 0) return `usage ${name} must be non-negative`;
    if (name !== 'moneyMicrosUsd' && !Number.isSafeInteger(value)) {
      return `usage ${name} must be an integer`;
    }
  }
  return undefined;
}

/**
 * @internal
 * Creates the stable state-aware error used by budget mutation failures.
 *
 * @param run - Run whose budget transition failed.
 * @param message - Non-sensitive failure detail.
 * @returns A checkpoint error carrying the current Run cursor.
 */
function budgetTransitionError(run: DurableRun, message: string): RunCheckpointError {
  return new RunCheckpointError(
    `Run ${run.id} ${message} from ${run.lifecycle}/${run.phase} at round ${run.round}.`,
  );
}
