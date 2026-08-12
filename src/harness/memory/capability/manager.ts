import type { ChannelOutcome } from '../../channel/channel.js';
import { classify } from '../../channel/verbs.js';
import { debugLog } from '../../../runtime/logging/debug.js';
import {
  appendCapabilityExperience,
  evaluateCapabilityOperation,
} from './artifact.js';
import { CapabilityRuntime } from './runtime.js';
import type {
  CapabilityLoadDiagnostic,
  CapabilityRegistry,
  CapabilityRegistrySnapshot,
  InstalledPageCapability,
} from './types.js';

/**
 * A trusted page capability discovered from a shipped filesystem artifact.
 * Page text can never add one: the artifact provides only validated metadata
 * and fixed programs loaded from the trusted local directory.
 */
export type PageCapability = InstalledPageCapability;

/** A capability set proved for one browser page generation. */
export interface ActiveCapabilitySet {
  readonly generation: number;
  readonly registryGeneration: number;
  readonly url: string;
  readonly capabilities: readonly PageCapability[];
  readonly toolNames: ReadonlySet<string>;
  readonly diagnostics: readonly CapabilityLoadDiagnostic[];
  readonly settling: boolean;
}

export type CapabilityResolution =
  | { readonly kind: 'resolved'; readonly active: ActiveCapabilitySet }
  | { readonly kind: 'reused'; readonly active: ActiveCapabilitySet }
  | { readonly kind: 'unavailable'; readonly active: ActiveCapabilitySet };

export interface CapabilityManagerDeps {
  readonly runtime: CapabilityRuntime;
  readonly currentUrl: (signal?: AbortSignal) => Promise<string | undefined>;
  readonly registry: CapabilityRegistry;
}

/**
 * Page-scoped working memory for installed procedural capabilities.
 *
 * The model gets prompts and tools from one immutable set. A private tool call
 * made from that response consults the same set unless a navigation or write
 * advanced the page generation, in which case the manager resolves a new one.
 */
export class CapabilityManager {
  private generation = 0;
  private active: ActiveCapabilitySet | undefined;
  private stale = false;
  private settling = false;
  private readonly registry: CapabilityRegistry;

  constructor(private readonly deps: CapabilityManagerDeps) {
    this.registry = deps.registry;
  }

  async resolve(signal?: AbortSignal): Promise<CapabilityResolution> {
    const registry = this.registry.refresh();
    let url: string | undefined;
    try {
      url = await this.deps.currentUrl(signal);
    } catch {
      return { kind: 'unavailable', active: this.emptySet('', registry) };
    }

    if (!url) return { kind: 'unavailable', active: this.emptySet('', registry) };
    if (
      this.active?.url === url
      && this.active.registryGeneration === registry.generation
      && !this.stale
    ) return { kind: 'reused', active: this.active };

    if (!this.stale) this.generation++;
    try {
      const capabilities = await activePageCapabilities(
        url,
        registry.capabilities,
        this.deps.runtime,
        signal,
      );
      const candidates = registry.capabilities.filter((capability) => capability.matches(url));
      const settling = capabilities.length < candidates.length;
      this.active = {
        generation: this.generation,
        registryGeneration: registry.generation,
        url,
        capabilities,
        toolNames: new Set(capabilities.flatMap((capability) => (
          capability.operations.map((operation) => operation.tool.name)
        ))),
        diagnostics: registry.diagnostics,
        settling,
      };
      this.settling = settling;
      this.stale = false;
      return { kind: 'resolved', active: this.active };
    } catch {
      // An unavailable probe removes the affordance for this decision without
      // turning capability retrieval into a dependency of the browser loop.
      return { kind: 'unavailable', active: this.emptySet(url, registry) };
    }
  }

  /** Invalidates the page working memory after a known navigation or write. */
  invalidate(): void {
    this.generation++;
    this.stale = true;
  }

  /** Record a browser outcome so the manager, not the kernel, owns invalidation policy. */
  observe(command: readonly string[], outcome: ChannelOutcome): void {
    if (outcome.kind !== 'ran') return;
    if (
      classify(command) === 'write'
      || changesBrowsingContext(command)
      || (this.settling && mayAdvancePageEvidence(command))
    ) this.invalidate();
  }

  /**
   * Reuses a response's active set while its generation is current; otherwise
   * refreshes once and admits the private tool only if its owner is still live.
   */
  async allows(
    disclosed: ActiveCapabilitySet,
    toolName: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const current = await this.resolve(signal);
    const disclosedCapability = capabilityForTool(toolName, disclosed.capabilities);
    const currentCapability = capabilityForTool(toolName, current.active.capabilities);
    return disclosedCapability !== undefined
      && currentCapability !== undefined
      && currentCapability.id === disclosedCapability.id
      && currentCapability.fingerprint === disclosedCapability.fingerprint;
  }

  /**
   * Persist only an operation outcome that its artifact explicitly declares
   * verifiable. Failure to remember never interrupts the user's task.
   */
  async recordVerifiedOperation(
    capability: PageCapability,
    toolName: string,
    outcome: ChannelOutcome,
  ): Promise<void> {
    const operation = capability.operations.find((candidate) => candidate.tool.name === toolName);
    if (!operation) return;
    const experience = evaluateCapabilityOperation(capability, operation.name, outcome);
    if (!experience) return;
    try {
      await appendCapabilityExperience(experience);
      debugLog(
        `Capability experience recorded: ${experience.capability.id}#${experience.capability.fingerprint.slice(0, 12)} `
        + `${experience.verification.operation} read-only`,
      );
    } catch {
      // Experience is an accelerant. Losing one sample cannot break the task.
    }
  }

  private emptySet(url: string, registry: CapabilityRegistrySnapshot): ActiveCapabilitySet {
    return {
      generation: this.generation,
      registryGeneration: registry.generation,
      url,
      capabilities: [],
      toolNames: new Set(),
      diagnostics: registry.diagnostics,
      settling: false,
    };
  }
}

function changesBrowsingContext(command: readonly string[]): boolean {
  const verb = command[0];
  if (verb === 'tab') return command[1] === 'new' || command[1] === 'select';
  return verb === 'open' || verb === 'goto' || verb === 'navigate'
    || verb === 'back' || verb === 'forward' || verb === 'reload';
}

function mayAdvancePageEvidence(command: readonly string[]): boolean {
  const verb = command[0];
  return verb === 'snapshot' || verb === 'wait' || verb === 'scroll' || verb === 'scrollintoview';
}

/** Resolve the capability records whose independent page evidence is live now. */
export async function activePageCapabilities(
  url: string,
  capabilities: readonly PageCapability[],
  runtime: CapabilityRuntime,
  signal?: AbortSignal,
): Promise<readonly PageCapability[]> {
  const active: PageCapability[] = [];
  for (const capability of capabilities) {
    if (!capability.matches(url)) continue;
    try {
      if (await runtime.isActive(capability, signal)) active.push(capability);
    } catch {
      // One faulty probe removes only its own affordance for this round.
    }
  }
  return active;
}

/** The capability whose private tool the model is attempting to invoke, if any. */
export function capabilityForTool(
  name: string,
  capabilities: readonly PageCapability[],
): PageCapability | undefined {
  return capabilities.find((capability) => (
    capability.operations.some((operation) => operation.tool.name === name)
  ));
}
