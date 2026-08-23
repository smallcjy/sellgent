import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  CapabilityLoadDiagnosticCode,
  CapabilityPackageResources,
  CapabilityPluginSource,
  InstalledCapability,
  JsonValue,
} from '../capability/sdk/types.js';

/** 单个代码插件安装失败；Registry 会隔离该插件并继续安装其余插件。 */
export class CapabilityArtifactError extends Error {
  constructor(
    readonly code: CapabilityLoadDiagnosticCode,
    message: string,
  ) {
    super(message);
  }
}

/** Artifact Store 使用的稳定内容摘要。 */
export function capabilityDigest(parts: readonly string[]): string {
  const hash = createHash('sha256');
  for (const part of parts) {
    hash.update(String(Buffer.byteLength(part, 'utf8')));
    hash.update(':');
    hash.update(part);
  }
  return hash.digest('hex');
}

/** 将一个显式注册的 TypeScript 插件与其披露文档、页面程序一起安装并指纹化。 */
export function installCapabilityPlugin(
  root: string,
  source: CapabilityPluginSource,
): InstalledCapability {
  validateDefinition(source);
  const directory = join(root, source.directory);
  const prompt = readResource(directory, source.promptPath, 'missing-document');
  if (!prompt.trim() || prompt.trimStart().startsWith('---')) {
    throw new CapabilityArtifactError(
      'invalid-plugin',
      `${source.directory}/${source.promptPath} must be a disclosure document without executable frontmatter.`,
    );
  }

  const programs = new Map<string, string>();
  if ('programPaths' in source) {
    for (const path of source.programPaths) {
      const program = readResource(directory, path, 'missing-resource');
      try {
        Function(program);
      } catch (error) {
        throw new CapabilityArtifactError(
          'invalid-program',
          `${source.directory}/${path} is not valid JavaScript: ${errorMessage(error)}`,
        );
      }
      programs.set(path, program);
    }
  }

  const fingerprint = capabilityDigest([
    JSON.stringify(source.definition),
    source.implementationRevision,
    prompt,
    ...[...programs.entries()].flatMap(([path, program]) => [path, program]),
  ]);
  const resources: CapabilityPackageResources = Object.freeze({
    prompt,
    program(path: string): string {
      const program = programs.get(path);
      if (program === undefined) {
        throw new CapabilityArtifactError(
          'missing-resource',
          `Capability ${source.definition.id} did not install page program ${path}.`,
        );
      }
      return program;
    },
    renderProgram(path: string, values: Readonly<Record<string, unknown>>): string {
      let rendered = this.program(path);
      for (const [token, value] of Object.entries(values)) {
        if (!/^__SELLGENT_[A-Z0-9_]+__$/.test(token) || rendered.split(token).length !== 2) {
          throw new CapabilityArtifactError(
            'invalid-program',
            `Capability program ${path} must contain exactly one reserved placeholder ${token}.`,
          );
        }
        rendered = rendered.replace(token, JSON.stringify(toJsonCompatible(value)));
      }
      return rendered;
    },
  });
  const identity = { id: source.definition.id, fingerprint, version: fingerprint };
  const implementation = source.create(resources, identity);
  return Object.freeze({
    ...source.definition,
    fingerprint,
    version: fingerprint,
    prompt,
    source: 'plugin' as const,
    implementation,
  }) as InstalledCapability;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readResource(
  directory: string,
  path: string,
  code: 'missing-document' | 'missing-resource',
): string {
  try {
    return readFileSync(join(directory, path), 'utf8');
  } catch (error) {
    throw new CapabilityArtifactError(code, `${path} could not be read: ${errorMessage(error)}`);
  }
}

function validateDefinition(source: CapabilityPluginSource): void {
  const definition = source.definition;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(definition.id)) {
    invalid(`Capability id ${JSON.stringify(definition.id)} is invalid.`);
  }
  if (!source.directory || !source.promptPath || !source.implementationRevision) {
    invalid(`Capability ${definition.id} has incomplete package metadata.`);
  }
  if (definition.operations.length === 0) {
    invalid(`Capability ${definition.id} must declare at least one operation.`);
  }
  const names = new Set<string>();
  const tools = new Set<string>();
  for (const operation of definition.operations) {
    if (names.has(operation.name)) invalid(`Capability ${definition.id} repeats operation ${operation.name}.`);
    if (tools.has(operation.tool.name)) invalid(`Capability ${definition.id} repeats tool ${operation.tool.name}.`);
    names.add(operation.name);
    tools.add(operation.tool.name);
    if (definition.kind === 'domain' && operation.effect !== 'read') {
      invalid(`Domain capability ${definition.id} cannot declare ${operation.effect}.`);
    }
  }
  if (definition.kind === 'page') {
    if (definition.activation.urlPatterns.length === 0) {
      invalid(`Page capability ${definition.id} must declare an activation URL pattern.`);
    }
    const probe = definition.operations.find(
      (operation) => operation.name === definition.activation.probeOperation,
    );
    if (!probe || probe.effect !== 'read') {
      invalid(`Page capability ${definition.id} activation must reference a read operation.`);
    }
  }
  for (const verification of definition.verifications) {
    const operation = definition.operations.find(
      (candidate) => candidate.name === verification.operation,
    );
    if (!operation || operation.effect !== 'read') {
      invalid(`Capability ${definition.id} verification must reference a read operation.`);
    }
  }
}

function invalid(message: string): never {
  throw new CapabilityArtifactError('invalid-plugin', message);
}

function toJsonCompatible(value: unknown): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(toJsonCompatible);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, toJsonCompatible(item)]),
    );
  }
  throw new CapabilityArtifactError('invalid-program', 'Page program input must be JSON-compatible.');
}
