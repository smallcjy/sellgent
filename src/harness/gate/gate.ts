import type { Channel, VerifiedChannelOutcome } from '../channel/channel.js';
import {
  CapabilityRuntime,
  type CapabilityInvocation,
} from '../memory/capability/runtime.js';
import type { Perception } from '../perception/perception.js';
import type { RiskLevel } from '../../runtime/logging/operationLog.js';
import type { PermissionLevel } from '../../runtime/config/config.js';
import {
  createCredential,
  type ApprovalCredential,
  type CredentialRequest,
} from './credential.js';
import type { AskFn, ConfirmStrength } from './confirmation.js';
import { RefWitness } from './refFreshness.js';
import {
  requestBatchWrite,
  requestWrite,
  type WriteFlowDeps,
} from './writeFlow.js';
import {
  requestChoose,
  requestCompositeWrite,
  type ChooseSpec,
  type CompositeFlowDeps,
} from './compositeFlow.js';

export type { ChooseSpec } from './compositeFlow.js';

export interface GateDeps {
  channel: Channel;
  perception: Perception;
  ask: AskFn;
  onBeforeAsk?: () => void;
  onAutoApproved?: (summary: string) => void;
  onCorrection?: (correction: string, proposed: string) => void;
  permissionLevel: PermissionLevel;
}

/**
 * The only public write entrance and the only approval-credential issuer.
 *
 * Flow modules own preflight and execution sequencing; this façade retains the
 * mutable permission policy, ref witness, page binding, and credential boundary.
 */
export class Gate {
  private readonly channel: Channel;
  private readonly perception: Perception;
  private readonly witness = new RefWitness();
  private readonly writeFlow: WriteFlowDeps;
  private readonly compositeFlow: CompositeFlowDeps;
  private permissionLevel: PermissionLevel;

  constructor(deps: GateDeps) {
    this.channel = deps.channel;
    this.perception = deps.perception;
    this.permissionLevel = deps.permissionLevel;

    const onBeforeAsk = deps.onBeforeAsk ?? (() => {});
    const onAutoApproved = deps.onAutoApproved ?? (() => {});
    const onCorrection = deps.onCorrection ?? (() => {});
    const flowBoundary = {
      channel: deps.channel,
      perception: deps.perception,
      ask: deps.ask,
      onBeforeAsk,
      onAutoApproved,
      onCorrection,
      decide: (sensitivity: 'ordinary' | 'sensitive') => this.decide(sensitivity),
      permissionLevel: () => this.permissionLevel,
      pageDigest: (signal?: AbortSignal) => this.getPageDigest(signal),
      issueCredential: (request: CredentialRequest) => this.issueCredential(request),
    };
    this.writeFlow = {
      ...flowBoundary,
      witness: this.witness,
    };
    this.compositeFlow = {
      ...flowBoundary,
      capabilityRuntime: new CapabilityRuntime(deps.channel),
      witnessPage: (signal?: AbortSignal) => this.witnessPage(signal),
    };
  }

  getPermissionLevel(): PermissionLevel {
    return this.permissionLevel;
  }

  setPermissionLevel(level: PermissionLevel): void {
    this.permissionLevel = level;
  }

  /**
   * Record the page identity that future writes must still match.
   *
   * Both witness and freshness use the same structured ref map. Mixing the
   * model-facing text snapshot with the JSON probe makes untouched container
   * names compare unequal, so the extra probe here is deliberate.
   */
  async witnessPage(signal?: AbortSignal): Promise<void> {
    this.witness.record(await this.perception.refMapWithColumns(signal));
  }

  async requestBatchWrite(
    commands: ReadonlyArray<readonly string[]>,
    purpose: string | undefined,
    signal?: AbortSignal,
  ): Promise<VerifiedChannelOutcome[]> {
    return requestBatchWrite(this.writeFlow, commands, purpose, signal);
  }

  async requestCompositeWrite(
    invocation: CapabilityInvocation,
    purpose: string | undefined,
    signal?: AbortSignal,
  ): Promise<VerifiedChannelOutcome> {
    return requestCompositeWrite(this.compositeFlow, invocation, purpose, signal);
  }

  async requestWrite(
    command: readonly string[],
    purpose: string | undefined,
    signal?: AbortSignal,
  ): Promise<VerifiedChannelOutcome> {
    return requestWrite(this.writeFlow, command, purpose, signal);
  }

  async requestChoose(
    spec: ChooseSpec,
    purpose: string | undefined,
    signal?: AbortSignal,
  ): Promise<VerifiedChannelOutcome> {
    return requestChoose(this.compositeFlow, spec, purpose, signal);
  }

  classifyRisk(command: readonly string[]): RiskLevel {
    const verb = command[0];
    if (verb === 'close' || verb === 'cookies' || verb === 'storage') return 'high';
    if (verb === 'fill' || verb === 'type' || verb === 'upload') return 'medium';
    return 'low';
  }

  describeLevel(level: PermissionLevel = this.permissionLevel): string {
    switch (level) {
      case 'default':
        return 'every change asks you first.';
      case 'accept-writes':
        return 'ordinary changes run without asking; payments, deletions, and credentials still ask.';
      case 'full-access':
        return 'nothing asks you, including payments, deletions, and credentials.';
    }
  }

  /** Credential construction stays physically inside the public Gate boundary. */
  private issueCredential(request: CredentialRequest): ApprovalCredential {
    return createCredential(request);
  }

  private decide(
    sensitivity: 'ordinary' | 'sensitive',
  ): { ask: boolean; strength?: ConfirmStrength } {
    switch (this.permissionLevel) {
      case 'default':
        return {
          ask: true,
          strength: sensitivity === 'sensitive' ? 'strong' : 'confirm',
        };
      case 'accept-writes':
        return sensitivity === 'sensitive'
          ? { ask: true, strength: 'strong' }
          : { ask: false };
      case 'full-access':
        return { ask: false };
    }
  }

  private async getPageDigest(signal?: AbortSignal): Promise<string> {
    const url = await this.perception.currentUrl(signal);
    return url || '(unknown)';
  }
}
