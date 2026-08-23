import type { ChannelOutcome } from '../../channel/channel.js';
import { classify } from '../../channel/verbs.js';
import type {
  CapabilityLoadDiagnostic,
  CapabilityRegistry,
  CapabilityRegistrySnapshot,
  InstalledCapability,
  InstalledPageCapability,
} from '../sdk/types.js';
import { CapabilityRuntime } from './runtime.js';

/** 已针对当前页面 generation 解析的插件披露集合。 */
export type ActiveCapabilitySet = {
  readonly generation: number;
  readonly registryGeneration: number;
  readonly url: string;
  readonly capabilities: readonly InstalledCapability[];
  readonly toolNames: ReadonlySet<string>;
  readonly diagnostics: readonly CapabilityLoadDiagnostic[];
  readonly settling: boolean;
};

export type CapabilityResolution =
  | { readonly kind: 'resolved'; readonly active: ActiveCapabilitySet }
  | { readonly kind: 'reused'; readonly active: ActiveCapabilitySet }
  | { readonly kind: 'unavailable'; readonly active: ActiveCapabilitySet };

export type CapabilityManagerDeps = {
  readonly runtime: CapabilityRuntime;
  readonly currentUrl: (signal?: AbortSignal) => Promise<string | undefined>;
  readonly registry: CapabilityRegistry;
};

/**
 * 管理插件 registry snapshot、Page 激活 generation 与渐进披露集合。
 *
 * @remarks Domain 插件不依赖页面且始终可披露；Page 插件必须同时通过 URL 候选匹配和实时
 * probe。Manager 不持久化经验，也不实现任何插件的页面或领域行为。
 */
export class CapabilityManager {
  private generation = 0;
  private active: ActiveCapabilitySet | undefined;
  private stale = false;
  private settling = false;

  constructor(private readonly deps: CapabilityManagerDeps) {}

  async resolve(signal?: AbortSignal): Promise<CapabilityResolution> {
    const registry = this.deps.registry.refresh();
    let url = '';
    let pageAvailable = true;
    try {
      url = await this.deps.currentUrl(signal) ?? '';
      pageAvailable = url.length > 0;
    } catch {
      pageAvailable = false;
    }

    if (
      this.active?.url === url
      && this.active.registryGeneration === registry.generation
      && !this.stale
    ) return { kind: 'reused', active: this.active };

    if (!this.stale) this.generation++;
    const domains = registry.capabilities.filter((capability) => capability.kind === 'domain');
    let pages: readonly InstalledPageCapability[] = [];
    let settling = false;
    if (pageAvailable) {
      const candidates = registry.capabilities.filter(
        (capability): capability is InstalledPageCapability => (
          capability.kind === 'page' && matchesUrl(capability.activation.urlPatterns, url)
        ),
      );
      pages = await activePageCapabilities(candidates, this.deps.runtime, signal);
      settling = pages.length < candidates.length;
    }
    const capabilities = [...domains, ...pages];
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
    return { kind: pageAvailable ? 'resolved' : 'unavailable', active: this.active };
  }

  /** 已知导航或页面写入后只使 Page 激活缓存失效。 */
  invalidate(): void {
    this.generation++;
    this.stale = true;
  }

  /** 浏览器事实可能改变 Page 激活证据时推进页面 generation。 */
  observe(command: readonly string[], outcome: ChannelOutcome): void {
    if (outcome.kind !== 'ran') return;
    if (
      classify(command) === 'write'
      || changesBrowsingContext(command)
      || (this.settling && mayAdvancePageEvidence(command))
    ) this.invalidate();
  }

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
      && currentCapability.kind === disclosedCapability.kind
      && currentCapability.fingerprint === disclosedCapability.fingerprint;
  }

  /** 调用前按 kind、ID 和内容指纹重验当前披露绑定。 */
  async allowsCapability(
    disclosed: ActiveCapabilitySet,
    capabilityId: string,
    fingerprint: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const current = await this.resolve(signal);
    const disclosedCapability = capabilityForId(capabilityId, disclosed.capabilities);
    const currentCapability = capabilityForId(capabilityId, current.active.capabilities);
    return disclosedCapability?.kind === currentCapability?.kind
      && disclosedCapability?.fingerprint === fingerprint
      && currentCapability?.fingerprint === fingerprint;
  }
}

/** 对 Page 候选逐个运行只读 probe；单个插件失败不影响其他插件。 */
export async function activePageCapabilities(
  candidates: readonly InstalledPageCapability[],
  runtime: CapabilityRuntime,
  signal?: AbortSignal,
): Promise<readonly InstalledPageCapability[]> {
  const active: InstalledPageCapability[] = [];
  for (const capability of candidates) {
    try {
      if (await runtime.isActive(capability, signal)) active.push(capability);
    } catch {
      // A broken probe removes only its own Page plugin from this disclosure round.
    }
  }
  return active;
}

export function capabilityForTool(
  name: string,
  capabilities: readonly InstalledCapability[],
): InstalledCapability | undefined {
  return capabilities.find((capability) => (
    capability.operations.some((operation) => operation.tool.name === name)
  ));
}

export function capabilityForId(
  id: string,
  capabilities: readonly InstalledCapability[],
): InstalledCapability | undefined {
  return capabilities.find((capability) => capability.id === id);
}

function matchesUrl(patterns: readonly string[], url: string): boolean {
  return patterns.some((pattern) => {
    const expression = pattern
      .split('*')
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*');
    return new RegExp(`^${expression}$`).test(url);
  });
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
