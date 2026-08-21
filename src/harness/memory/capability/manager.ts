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
 * 从随程序发布的文件系统 artifact 中发现的可信页面能力。页面文本不能动态新增能力；
 * 元数据和固定程序只从可信本地目录加载并经过验证。
 */
export type PageCapability = InstalledPageCapability;

/** 已针对某一浏览器页面 generation 验证的 Capability 集合。 */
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
 * 已安装程序性能力的页面级工作记忆。模型在一轮中看到的 Prompt 和工具来自同一不可变
 * 集合；只有导航或写入推进页面 generation 后，后续调用才重新解析能力集合。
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

  /**
   * 为当前 URL 和 registry generation 解析可用 Capability，并缓存本次解析集合。
   * probe 故障返回空集合而不阻塞浏览器；候选尚未全部激活时标记 settling，
   * 让后续页面观察有机会推进 generation 并重新验证。
   */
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
      // probe 不可用时仅移除本轮能力入口，不能让 Capability 解析成为浏览器主循环依赖。
      return { kind: 'unavailable', active: this.emptySet(url, registry) };
    }
  }

  /** 已知导航或写入后使页面级能力缓存失效。 */
  invalidate(): void {
    this.generation++;
    this.stale = true;
  }

  /** 观察浏览器结果；缓存失效策略由 Manager 持有，而非散落在 Kernel。 */
  observe(command: readonly string[], outcome: ChannelOutcome): void {
    if (outcome.kind !== 'ran') return;
    if (
      classify(command) === 'write'
      || changesBrowsingContext(command)
      || (this.settling && mayAdvancePageEvidence(command))
    ) this.invalidate();
  }

  /**
   * generation 未变化时复用模型响应对应的集合；否则刷新一次，且仅当工具所属 Capability
   * 仍然有效时才允许执行。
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

  /** 通用入口按能力身份校验披露集合和 dispatch 时实时集合，没有私有工具名旁路。 */
  async allowsCapability(
    disclosed: ActiveCapabilitySet,
    capabilityId: string,
    fingerprint: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const current = await this.resolve(signal);
    const disclosedCapability = capabilityForId(capabilityId, disclosed.capabilities);
    const currentCapability = capabilityForId(capabilityId, current.active.capabilities);
    return disclosedCapability?.fingerprint === fingerprint
      && currentCapability?.fingerprint === fingerprint;
  }

  /**
   * 只持久化 artifact 明确声明可验证的操作结果；记录经验失败不能中断用户任务。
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
      // 经验只用于加速，丢失一条样本不能破坏主任务。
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

/** 解析当前具有独立有效页面证据的 Capability 记录。 */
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
      // 单个 probe 故障只移除自身在本轮的能力入口。
    }
  }
  return active;
}

/** 查找模型正在调用的私有工具所属 Capability。 */
export function capabilityForTool(
  name: string,
  capabilities: readonly PageCapability[],
): PageCapability | undefined {
  return capabilities.find((capability) => (
    capability.operations.some((operation) => operation.tool.name === name)
  ));
}

/** 按稳定 artifact ID 查找模型回合或实时页面中的能力。 */
export function capabilityForId(
  id: string,
  capabilities: readonly PageCapability[],
): PageCapability | undefined {
  return capabilities.find((capability) => capability.id === id);
}
