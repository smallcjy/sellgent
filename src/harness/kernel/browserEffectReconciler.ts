import { durableFactDigest } from '../durable/effectContract.js';
import type {
  ActionEffectReconciler,
  ActionEffectResult,
} from '../durable/actionEffect.js';
import type { Perception, RefIdentity } from '../perception/perception.js';
import type {
  DurableAction,
  DurableTargetIdentity,
} from '../session/sessionStore.js';

/**
 * 将 Durable Effect Contract 与重启后的实时浏览器事实进行只读对账。
 *
 * @remarks
 * 本类不持有 Channel 写能力，也不接收旧 ref 或 approval credential；类型边界使恢复路径
 * 只能重新定位目标并读取状态，不能重放中断动作。
 */
export class BrowserEffectReconciler implements ActionEffectReconciler {
  constructor(private readonly perception: Perception) {}

  async reconcileAction(
    action: DurableAction,
    signal?: AbortSignal,
  ): Promise<ActionEffectResult> {
    if (action.status !== 'unknown') {
      return recoveryRequired('The interrupted write is not in the UNKNOWN state.');
    }
    if (action.reconciliation.kind === 'unsupported' || !action.target) {
      return recoveryRequired('This interrupted write has no automatic reconciliation contract.');
    }

    const url = await this.perception.currentUrl(signal);
    if (!url) {
      return recoveryRequired('The live page URL could not be read.');
    }
    const livePageDigest = durableFactDigest(url);
    if (action.reconciliation.kind === 'url_equals') {
      return this.reconcileNavigation(
        action.pageDigest,
        livePageDigest,
        action.reconciliation.expectedBeforeDigest,
        action.reconciliation.expectedAfterDigest,
      );
    }
    if (livePageDigest !== action.pageDigest) {
      return recoveryRequired('The live page no longer matches the page where the write was dispatched.');
    }

    const ref = await this.resolveTarget(action.target, signal);
    if (typeof ref !== 'string') return ref;

    switch (action.reconciliation.kind) {
      case 'fill_value':
        return this.reconcileValue(
          ref,
          { expectedAfterDigest: action.reconciliation.expectedValueDigest },
          signal,
        );
      case 'value_equals':
        return this.reconcileValue(
          ref,
          {
            expectedBeforeDigest: action.reconciliation.expectedBeforeDigest,
            expectedAfterDigest: action.reconciliation.expectedAfterDigest,
          },
          signal,
        );
      case 'checked_equals':
        return this.reconcileChecked(
          ref,
          action.target.role,
          action.reconciliation.expectedBefore,
          action.reconciliation.expectedAfter,
          signal,
        );
      case 'expanded_equals':
        return this.reconcileExpanded(
          ref,
          action.target.role,
          action.reconciliation.expectedBefore,
          action.reconciliation.expectedAfter,
          signal,
        );
    }
  }

  private async resolveTarget(
    target: DurableTargetIdentity,
    signal?: AbortSignal,
  ): Promise<string | ActionEffectResult> {
    const refs = target.column === undefined
      ? await this.perception.refMap(signal)
      : await this.perception.refMapWithColumns(signal);
    const matches = [...refs.entries()].filter(([, identity]) => (
      sameDurableIdentity(target, identity)
    ));
    if (matches.length !== 1) {
      return recoveryRequired(
        matches.length === 0
          ? 'The write target is no longer present on the live page.'
          : 'The write target is ambiguous on the live page.',
      );
    }
    return `@${matches[0]![0]}`;
  }

  private async reconcileValue(
    ref: string,
    contract: {
      expectedBeforeDigest?: string;
      expectedAfterDigest: string;
    },
    signal?: AbortSignal,
  ): Promise<ActionEffectResult> {
    const observed = await this.perception.value(ref, signal);
    if (observed.exitCode !== 0) {
      return recoveryRequired('The live value of the write target could not be read.');
    }
    const observedDigest = durableFactDigest(observed.text);
    if (observedDigest === contract.expectedAfterDigest) return effectVerified();
    if (contract.expectedBeforeDigest === undefined) {
      return recoveryRequired('The live value does not match the effect expected from the interrupted write.');
    }
    if (observedDigest === contract.expectedBeforeDigest) {
      return recoveryRequired(
        'The live target still matches its pre-write value; the interrupted write was not replayed.',
      );
    }
    return recoveryRequired('The live value matches neither side of the interrupted write contract.');
  }

  private async reconcileChecked(
    ref: string,
    role: string,
    expectedBefore: boolean,
    expectedAfter: boolean,
    signal?: AbortSignal,
  ): Promise<ActionEffectResult> {
    const ariaChecked = await this.perception.attribute(ref, 'aria-checked', signal);
    if (ariaChecked.text.trim().toLowerCase() === 'mixed') {
      return recoveryRequired('The live checkbox has an indeterminate state and cannot be reconciled automatically.');
    }
    const observed = await this.perception.state(ref, role, signal);
    if (typeof observed?.checked !== 'boolean') {
      return recoveryRequired('The live checked state of the write target could not be read.');
    }
    if (observed.checked === expectedAfter) return effectVerified();
    if (observed.checked === expectedBefore) {
      return recoveryRequired(
        'The live target still matches its pre-write checked state; the interrupted write was not replayed.',
      );
    }
    return recoveryRequired('The live checked state matches neither side of the interrupted write contract.');
  }

  private async reconcileExpanded(
    ref: string,
    role: string,
    expectedBefore: boolean,
    expectedAfter: boolean,
    signal?: AbortSignal,
  ): Promise<ActionEffectResult> {
    const observed = await this.perception.state(ref, role, signal);
    if (typeof observed?.expanded !== 'boolean') {
      return recoveryRequired('The live expanded state of the click target could not be read.');
    }
    if (observed.expanded === expectedAfter) return effectVerified();
    if (observed.expanded === expectedBefore) {
      return recoveryRequired(
        'The live target still matches its pre-click expanded state; the interrupted click was not replayed.',
      );
    }
    return recoveryRequired('The live expanded state matches neither side of the interrupted click contract.');
  }

  private reconcileNavigation(
    pageDigest: string,
    livePageDigest: string,
    expectedBeforeDigest: string,
    expectedAfterDigest: string,
  ): ActionEffectResult {
    if (pageDigest !== expectedBeforeDigest) {
      return recoveryRequired('The navigation contract does not match its dispatch page.');
    }
    if (livePageDigest === expectedAfterDigest) return effectVerified();
    if (livePageDigest === expectedBeforeDigest) {
      return recoveryRequired(
        'The browser is still on the pre-navigation page; the interrupted click was not replayed.',
      );
    }
    return recoveryRequired('The live URL matches neither side of the interrupted navigation contract.');
  }
}

function sameDurableIdentity(
  expected: DurableTargetIdentity,
  observed: RefIdentity,
): boolean {
  return expected.role === observed.role
    && expected.name === observed.name
    && (expected.column === undefined || expected.column === observed.column);
}

function effectVerified(): ActionEffectResult {
  return {
    status: 'verified',
    content: 'The expected post-write state matches the live page.',
  };
}

function recoveryRequired(content: string): ActionEffectResult {
  return { status: 'recovery_required', content };
}
