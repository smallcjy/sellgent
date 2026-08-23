import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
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
const PLUGIN_FILES = ['plugin.js', 'plugin.mjs', 'plugin.ts'] as const;

type LoadedCapability = {
  directory: string;
  capability: InstalledCapability;
};

/**
 * 从用户资产目录发现可信代码插件，并向 Host 暴露不可变 registry snapshot。
 *
 * @remarks `capabilities/` 不属于源码仓库。每个一级子目录必须导出且只导出一个符合 SDK
 * 契约的插件源；单个用户插件加载失败只形成隔离诊断，不阻断其余插件或无插件启动。
 */
export class PluginCapabilityRegistry implements CapabilityRegistry {
  private snapshot: CapabilityRegistrySnapshot = Object.freeze({
    generation: 0,
    capabilities: Object.freeze([]),
    diagnostics: Object.freeze([]),
  });
  private signature = '';

  constructor(private readonly root = CAPABILITIES_DIR) {}

  async refresh(): Promise<CapabilityRegistrySnapshot> {
    const discovery = await discoverPluginSources(this.root);
    const discovered = installPlugins(this.root, discovery.sources, discovery.diagnostics);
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
}

function installPlugins(
  root: string,
  sources: readonly CapabilityPluginSource[],
  discoveryDiagnostics: readonly CapabilityLoadDiagnostic[],
): {
  signature: string;
  capabilities: readonly InstalledCapability[];
  diagnostics: readonly CapabilityLoadDiagnostic[];
} {
  const diagnostics: CapabilityLoadDiagnostic[] = [...discoveryDiagnostics];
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

type PluginDiscovery = {
  sources: readonly CapabilityPluginSource[];
  diagnostics: readonly CapabilityLoadDiagnostic[];
};

/** @internal 发现用户目录中的代码插件，并把包级错误转换为隔离诊断。 */
async function discoverPluginSources(root: string): Promise<PluginDiscovery> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { sources: [], diagnostics: [] };
    return {
      sources: [],
      diagnostics: [{
        directory: '.',
        code: 'registry-unavailable',
        message: `Capability directory could not be read: ${errorMessage(error)}`,
      }],
    };
  }

  const sources: CapabilityPluginSource[] = [];
  const diagnostics: CapabilityLoadDiagnostic[] = [];
  const directories = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const directory of directories) {
    try {
      sources.push(await importPluginSource(root, directory));
    } catch (error) {
      diagnostics.push({
        directory,
        code: 'invalid-plugin',
        message: errorMessage(error),
      });
    }
  }
  return { sources, diagnostics };
}

/** @internal 加载一个用户插件入口，并把目录身份绑定到导出的插件源。 */
async function importPluginSource(
  root: string,
  directory: string,
): Promise<CapabilityPluginSource> {
  let entryPath: string | undefined;
  let entryVersion = '';
  for (const file of PLUGIN_FILES) {
    const candidate = join(root, directory, file);
    try {
      const metadata = await stat(candidate);
      if (!metadata.isFile()) continue;
      entryPath = candidate;
      entryVersion = `${metadata.size}-${metadata.mtimeMs}`;
      break;
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
  }
  if (!entryPath) {
    throw new Error(
      `Capability package ${directory} must contain one of: ${PLUGIN_FILES.join(', ')}.`,
    );
  }

  const url = pathToFileURL(entryPath);
  url.searchParams.set('sellgent-plugin', entryVersion);
  const namespace = await import(url.href) as Record<string, unknown>;
  const exported = [...new Set(Object.values(namespace).filter(isCapabilityPluginSource))];
  if (exported.length !== 1) {
    throw new Error(
      `Capability package ${directory} must export exactly one CapabilityPluginSource; found ${exported.length}.`,
    );
  }
  const source = exported[0]!;
  if (source.directory !== directory) {
    throw new Error(
      `Capability package directory ${directory} does not match exported directory ${JSON.stringify(source.directory)}.`,
    );
  }
  return source;
}

function isCapabilityPluginSource(value: unknown): value is CapabilityPluginSource {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<CapabilityPluginSource>;
  return typeof candidate.directory === 'string'
    && typeof candidate.implementationRevision === 'string'
    && typeof candidate.promptPath === 'string'
    && typeof candidate.definition === 'object'
    && candidate.definition !== null
    && typeof candidate.create === 'function';
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error
    ? String(error.code)
    : undefined;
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
