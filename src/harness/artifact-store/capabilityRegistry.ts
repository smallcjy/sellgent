import { join } from 'node:path';
import { aePricingCalculatorPlugin } from '../../../capabilities/ae-pricing-calculator/plugin.js';
import { aliexpressSkuTablePlugin } from '../../../capabilities/aliexpress-sku-table/plugin.js';
import { getBaseDir } from '../../runtime/env/baseDir.js';
import type {
  CapabilityLoadDiagnostic,
  CapabilityPluginSource,
  CapabilityRegistry,
  CapabilityRegistrySnapshot,
  InstalledCapability,
} from '../capability/sdk/types.js';
import {
  CapabilityArtifactError,
  capabilityDigest,
  errorMessage,
  installCapabilityPlugin,
} from './capabilityArtifact.js';

const CAPABILITIES_DIR = join(getBaseDir(), 'capabilities');
const INSTALLED_PLUGIN_SOURCES: readonly CapabilityPluginSource[] = [
  aliexpressSkuTablePlugin,
  aePricingCalculatorPlugin,
];

type LoadedCapability = {
  directory: string;
  capability: InstalledCapability;
};

/** Artifact Store 安装显式注册的可信代码插件，并向 Host 暴露不可变 registry snapshot。 */
export class PluginCapabilityRegistry implements CapabilityRegistry {
  private snapshot: CapabilityRegistrySnapshot = Object.freeze({
    generation: 0,
    capabilities: Object.freeze([]),
    diagnostics: Object.freeze([]),
  });
  private signature = '';

  constructor(
    private readonly root = CAPABILITIES_DIR,
    private readonly reservedToolNames: ReadonlySet<string> = new Set(),
    private readonly sources: readonly CapabilityPluginSource[] = INSTALLED_PLUGIN_SOURCES,
  ) {}

  refresh(): CapabilityRegistrySnapshot {
    const discovered = installPlugins(this.root, this.sources, this.reservedToolNames);
    if (discovered.signature === this.signature) return this.snapshot;
    this.signature = discovered.signature;
    this.snapshot = Object.freeze({
      generation: this.snapshot.generation + 1,
      capabilities: Object.freeze(discovered.capabilities),
      diagnostics: Object.freeze(discovered.diagnostics),
    });
    return this.snapshot;
  }

  current(): CapabilityRegistrySnapshot {
    return this.snapshot;
  }

  capabilityForTool(
    toolName: string,
    snapshot = this.snapshot,
  ): InstalledCapability | undefined {
    return snapshot.capabilities.find((capability) => (
      capability.operations.some((operation) => operation.tool.name === toolName)
    ));
  }
}

function installPlugins(
  root: string,
  sources: readonly CapabilityPluginSource[],
  reservedToolNames: ReadonlySet<string>,
): {
  signature: string;
  capabilities: readonly InstalledCapability[];
  diagnostics: readonly CapabilityLoadDiagnostic[];
} {
  const diagnostics: CapabilityLoadDiagnostic[] = [];
  const loaded: LoadedCapability[] = [];
  const signatures: string[] = [];
  for (const source of sources) {
    try {
      const capability = installCapabilityPlugin(root, source);
      loaded.push({ directory: source.directory, capability });
      signatures.push(capabilityDigest([source.directory, capability.fingerprint]));
    } catch (error) {
      const artifactError = error instanceof CapabilityArtifactError
        ? error
        : new CapabilityArtifactError('invalid-plugin', errorMessage(error));
      diagnostics.push({
        directory: source.directory,
        capabilityId: source.definition.id,
        code: artifactError.code,
        message: artifactError.message,
      });
      signatures.push(capabilityDigest([
        source.directory,
        source.definition.id,
        artifactError.code,
        artifactError.message,
      ]));
    }
  }

  const rejected = new Set<LoadedCapability>();
  const byId = groupBy(loaded, (candidate) => candidate.capability.id);
  const byTool = groupBy(
    loaded.flatMap((candidate) => candidate.capability.operations.map((operation) => ({
      candidate,
      key: operation.tool.name,
    }))),
    (entry) => entry.key,
  );
  for (const [id, owners] of byId) {
    if (owners.length < 2) continue;
    for (const owner of owners) {
      rejected.add(owner);
      diagnostics.push({
        directory: owner.directory,
        capabilityId: id,
        code: 'duplicate-id',
        message: `Capability id ${id} is also declared by another plugin.`,
      });
    }
  }
  for (const [toolName, entries] of byTool) {
    const owners = entries.map((entry) => entry.candidate);
    if (owners.length < 2 && !reservedToolNames.has(toolName)) continue;
    for (const owner of owners) {
      rejected.add(owner);
      diagnostics.push({
        directory: owner.directory,
        capabilityId: owner.capability.id,
        code: 'duplicate-tool-name',
        message: reservedToolNames.has(toolName)
          ? `Capability tool ${toolName} conflicts with a built-in tool.`
          : `Capability tool ${toolName} is also declared by another plugin.`,
      });
    }
  }

  return {
    signature: capabilityDigest([
      ...signatures,
      ...diagnostics.map((item) => JSON.stringify(item)),
    ]),
    capabilities: loaded
      .filter((candidate) => !rejected.has(candidate))
      .map((candidate) => candidate.capability),
    diagnostics,
  };
}

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = grouped.get(key);
    if (group) group.push(item);
    else grouped.set(key, [item]);
  }
  return grouped;
}
