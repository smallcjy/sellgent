import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { getBaseDir } from '../../../runtime/env/baseDir.js';
import {
  CapabilityArtifactError,
  capabilityDigest,
  errorMessage,
  loadCapability,
} from './artifact.js';
import type {
  CapabilityLoadDiagnostic,
  CapabilityRegistry,
  CapabilityRegistrySnapshot,
  InstalledPageCapability,
} from './types.js';

const CAPABILITIES_DIR = join(getBaseDir(), 'capabilities');

interface LoadedCapability {
  readonly directory: string;
  readonly capability: InstalledPageCapability;
}

interface CapabilityDiscovery {
  readonly signature: string;
  readonly capabilities: readonly InstalledPageCapability[];
  readonly diagnostics: readonly CapabilityLoadDiagnostic[];
}

/**
 * A local Capability directory is the installation boundary. Refreshing reads
 * disk truth again; one malformed artifact becomes a diagnostic, never a
 * process-start failure or a reason to hide the other capabilities.
 */
export class FilesystemCapabilityRegistry implements CapabilityRegistry {
  private snapshot: CapabilityRegistrySnapshot = Object.freeze({
    generation: 0,
    capabilities: Object.freeze([]),
    diagnostics: Object.freeze([]),
  });
  private signature = '';

  constructor(
    private readonly root = CAPABILITIES_DIR,
    private readonly reservedToolNames: ReadonlySet<string> = new Set(),
  ) {}

  refresh(): CapabilityRegistrySnapshot {
    const discovered = discoverCapabilities(this.root, this.reservedToolNames);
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
  ): InstalledPageCapability | undefined {
    return snapshot.capabilities.find((capability) => (
      capability.operations.some((operation) => operation.tool.name === toolName)
    ));
  }
}

function discoverCapabilities(
  root: string,
  reservedToolNames: ReadonlySet<string>,
): CapabilityDiscovery {
  const diagnostics: CapabilityLoadDiagnostic[] = [];
  const loaded: LoadedCapability[] = [];
  const sourceSignatures: string[] = [];
  let directories: string[];
  try {
    directories = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    const diagnostic = {
      directory: '.',
      code: 'registry-unavailable' as const,
      message: `Capability directory could not be read: ${errorMessage(error)}`,
    };
    return {
      signature: capabilityDigest([diagnostic.code, diagnostic.message]),
      capabilities: [],
      diagnostics: [diagnostic],
    };
  }

  for (const directory of directories) {
    const dir = join(root, directory);
    let document: string;
    try {
      document = readFileSync(join(dir, 'CAPABILITY.md'), 'utf8');
    } catch (error) {
      const diagnostic = {
        directory,
        code: 'missing-document' as const,
        message: `CAPABILITY.md could not be read: ${errorMessage(error)}`,
      };
      diagnostics.push(diagnostic);
      sourceSignatures.push(capabilityDigest([directory, diagnostic.code, diagnostic.message]));
      continue;
    }
    try {
      const capability = loadCapability(dir, document);
      loaded.push({ directory, capability });
      sourceSignatures.push(capabilityDigest([directory, capability.fingerprint]));
    } catch (error) {
      const artifactError = error instanceof CapabilityArtifactError
        ? error
        : new CapabilityArtifactError('invalid-frontmatter', errorMessage(error));
      diagnostics.push({
        directory,
        code: artifactError.code,
        message: artifactError.message,
      });
      sourceSignatures.push(capabilityDigest([
        directory,
        capabilityDigest([document]),
        artifactError.code,
        artifactError.message,
      ]));
    }
  }

  const rejected = new Set<LoadedCapability>();
  const byId = new Map<string, LoadedCapability[]>();
  const byTool = new Map<string, LoadedCapability[]>();
  for (const candidate of loaded) {
    const idOwners = byId.get(candidate.capability.id) ?? [];
    idOwners.push(candidate);
    byId.set(candidate.capability.id, idOwners);
    for (const operation of candidate.capability.operations) {
      const toolOwners = byTool.get(operation.tool.name) ?? [];
      toolOwners.push(candidate);
      byTool.set(operation.tool.name, toolOwners);
    }
  }
  for (const [id, owners] of byId) {
    if (owners.length < 2) continue;
    for (const owner of owners) {
      rejected.add(owner);
      diagnostics.push({
        directory: owner.directory,
        capabilityId: id,
        code: 'duplicate-id',
        message: `Capability id ${id} is also declared by another directory.`,
      });
    }
  }
  for (const [toolName, owners] of byTool) {
    if (owners.length < 2 && !reservedToolNames.has(toolName)) continue;
    for (const owner of owners) {
      rejected.add(owner);
      diagnostics.push({
        directory: owner.directory,
        capabilityId: owner.capability.id,
        code: 'duplicate-tool-name',
        message: reservedToolNames.has(toolName)
          ? `Capability tool ${toolName} conflicts with a built-in tool.`
          : `Capability tool ${toolName} is also declared by another capability.`,
      });
    }
  }

  const capabilities = loaded
    .filter((candidate) => !rejected.has(candidate))
    .map((candidate) => candidate.capability);
  const signature = capabilityDigest([
    ...sourceSignatures,
    ...diagnostics.map((item) => [
      item.directory,
      item.capabilityId ?? '',
      item.code,
      item.message,
    ].join('\0')),
  ]);
  return { signature, capabilities, diagnostics };
}
