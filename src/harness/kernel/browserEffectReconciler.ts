import { durableFactDigest } from '../durable/effectContract.js';
import type {
  ActionEffectReconciler,
  ActionEffectResult,
  ActionExpectedEffectVerifier,
} from '../durable/actionEffect.js';
import type { Perception } from '../perception/perception.js';
import { SemanticTargetResolver } from '../perception/semanticTarget.js';
import {
  capabilityForId,
  type CapabilityManager,
} from '../capability/host/manager.js';
import type { CapabilityRuntime } from '../capability/host/runtime.js';
import type {
  DurableAction,
} from '../durable/run.js';

/**
 * 将 Durable Effect Contract 与重启后的实时浏览器事实进行只读对账。
 *
 * @remarks
 * 本类不持有 Channel 写能力，也不接收旧 ref 或 approval credential；类型边界使恢复路径
 * 只能重新定位目标并读取状态，不能重放中断动作。
 */
export class BrowserEffectReconciler implements
  ActionEffectReconciler,
  ActionExpectedEffectVerifier {
  private readonly targets: SemanticTargetResolver;

  constructor(
    private readonly perception: Perception,
    private readonly capabilities?: {
      manager: CapabilityManager;
      runtime: Pick<CapabilityRuntime, 'bindOperation' | 'prepareCompositeWrite'>;
    },
  ) {
    this.targets = new SemanticTargetResolver(perception);
  }

  async reconcileAction(
    action: DurableAction,
    signal?: AbortSignal,
  ): Promise<ActionEffectResult> {
    if (action.status !== 'unknown') {
      return recoveryRequired('The interrupted write is not in the UNKNOWN state.');
    }
    return this.verifyExpectedAfter(action, signal);
  }

  /** Completion 检查只读取并比较 expected-after；不要求 Action 仍处于 UNKNOWN。 */
  async verifyExpectedAfter(
    action: DurableAction,
    signal?: AbortSignal,
  ): Promise<ActionEffectResult> {
    if (action.reconciliation.kind === 'capability_manifest') {
      return this.reconcileCapabilityManifest(action, signal);
    }
    if (action.reconciliation.kind === 'unsupported' || !action.target) {
      return recoveryRequired('This write has no automatic expected-after verification contract.');
    }

    const url = await this.perception.currentUrl(signal, true);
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

    const resolved = await this.targets.resolve(action.target, signal, true);
    if (!resolved.ok) return recoveryRequired(resolved.reason);
    const ref = resolved.target.ref;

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

  private async reconcileCapabilityManifest(
    action: DurableAction,
    signal?: AbortSignal,
  ): Promise<ActionEffectResult> {
    const contract = action.reconciliation;
    if (contract.kind !== 'capability_manifest' || !this.capabilities) {
      return recoveryRequired('The capability manifest verifier is not available.');
    }
    const url = await this.perception.currentUrl(signal, true);
    if (!url || durableFactDigest(url) !== action.pageDigest) {
      return recoveryRequired('The live page no longer matches the capability manifest page.');
    }
    const active = (await this.capabilities.manager.resolve(signal)).active;
    const capability = capabilityForId(contract.capabilityId, active.capabilities);
    if (!capability || capability.fingerprint !== contract.fingerprint) {
      return recoveryRequired('The approved capability artifact is not active on the live page.');
    }
    const resolved = this.capabilities.runtime.bindOperation(
      capability,
      contract.operationName,
      contract.input,
    );
    if (!resolved.ok) return recoveryRequired(resolved.message);
    if (resolved.invocation.kind !== 'page' || resolved.invocation.operation.effect !== 'composite-write') {
      return recoveryRequired('The approved capability is not a Page write plugin operation.');
    }
    const prepared = await this.capabilities.runtime.prepareCompositeWrite(
      resolved.invocation,
      signal,
    );
    if (!prepared.ok || durableFactDigest(prepared.plan.pageDigest) !== action.pageDigest) {
      return recoveryRequired(
        prepared.ok
          ? 'The capability manifest moved to a different page.'
          : prepared.message,
      );
    }
    if (
      JSON.stringify(prepared.plan.targets.map((target) => target.id))
      !== JSON.stringify(contract.targetIds)
      || durableFactDigest(prepared.plan.expectedAfter)
        !== contract.expectedAfterDigest
    ) {
      return recoveryRequired('The live capability manifest no longer has the approved target set.');
    }
    const observedDigest = durableFactDigest(prepared.plan.expectedBefore);
    if (observedDigest === contract.expectedAfterDigest) return effectVerified();
    if (observedDigest === contract.expectedBeforeDigest) {
      return effectAbsent(
        'The live capability targets still match their pre-write values; the interrupted manifest was not replayed.',
      );
    }
    return recoveryRequired(
      'The live capability targets match neither side of the approved manifest contract.',
    );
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
      return effectAbsent(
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
    const observed = await this.perception.state(ref, role, signal, true);
    if (typeof observed?.checked !== 'boolean') {
      return recoveryRequired('The live checked state of the write target could not be read.');
    }
    if (observed.checked === expectedAfter) return effectVerified();
    if (observed.checked === expectedBefore) {
      return effectAbsent(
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
    const observed = await this.perception.state(ref, role, signal, true);
    if (typeof observed?.expanded !== 'boolean') {
      return recoveryRequired('The live expanded state of the click target could not be read.');
    }
    if (observed.expanded === expectedAfter) return effectVerified();
    if (observed.expanded === expectedBefore) {
      return effectAbsent(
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
      return effectAbsent(
        'The browser is still on the pre-navigation page; the interrupted click was not replayed.',
      );
    }
    return recoveryRequired('The live URL matches neither side of the interrupted navigation contract.');
  }
}

function effectVerified(): ActionEffectResult {
  return {
    status: 'verified',
    content: 'The expected post-write state matches the live page.',
  };
}

function effectAbsent(content: string): ActionEffectResult {
  return { status: 'failed', content };
}

function recoveryRequired(content: string): ActionEffectResult {
  return { status: 'recovery_required', content };
}
