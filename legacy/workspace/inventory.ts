import { createHash } from 'node:crypto';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { authorizePath } from './scope.js';
import type { InventoryResult, SourceMaterialRole, SourceSnapshot, WorkspaceScope } from './types.js';

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function nextGeneration(previous: InventoryResult | undefined): number {
  return previous && (previous.status === 'ready' || previous.status === 'valid_empty') ? previous.generation + 1 : 1;
}

function failureFor(error: unknown): Extract<InventoryResult, { status: 'unreadable' | 'failed' }> {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'EACCES' || code === 'EPERM') return { status: 'unreadable', reasonCode: 'source_unreadable' };
  return { status: 'failed', reasonCode: 'source_scan_failed' };
}

async function filesBelow(scope: WorkspaceScope, directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const candidate = join(directory, entry.name);
    const authorization = await authorizePath(scope, candidate, { kind: 'read', actor: 'kernel' });
    if (!authorization.allowed || authorization.region.kind !== 'user_source') {
      throw new Error('Source path is outside its authorized region');
    }
    if (entry.isDirectory()) files.push(...await filesBelow(scope, authorization.canonicalPath));
    else if (entry.isFile()) files.push(authorization.canonicalPath);
    else if (entry.isSymbolicLink()) {
      // authorizePath has canonicalized the target; only regular source files are admitted.
      const targetEntries = await readdir(authorization.canonicalPath, { withFileTypes: true }).catch(() => undefined);
      if (targetEntries) files.push(...await filesBelow(scope, authorization.canonicalPath));
      else files.push(authorization.canonicalPath);
    }
  }
  return files;
}

function materialRoleFor(scope: WorkspaceScope, canonicalPath: string): SourceMaterialRole | undefined {
  const regions = scope.regions.filter((region): region is typeof region & { readonly kind: 'user_source'; readonly materialRole: SourceMaterialRole } =>
    region.kind === 'user_source' && region.materialRole !== undefined && isWithin(region.canonicalRoot, canonicalPath));
  return regions.length === 1 ? regions[0].materialRole : undefined;
}

function isWithin(root: string, candidate: string): boolean {
  const normalizedRoot = root.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();
  const normalizedCandidate = candidate.replace(/\\/g, '/').toLowerCase();
  return normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(`${normalizedRoot}/`);
}

async function snapshot(scope: WorkspaceScope, canonicalPath: string): Promise<SourceSnapshot> {
  const authorization = await authorizePath(scope, canonicalPath, { kind: 'read', actor: 'kernel' });
  if (!authorization.allowed || authorization.region.kind !== 'user_source') throw new Error('Source path is outside its authorized region');
  const content = await readFile(authorization.canonicalPath);
  const contentHash = sha256(content);
  const materialRole = materialRoleFor(scope, authorization.canonicalPath);
  if (!materialRole) throw new Error('Source material role is not explicitly mapped');
  const identity = `${scope.taskId}\0user_source\0${materialRole}\0${authorization.canonicalPath}`;
  return {
    sourceId: sha256(identity),
    taskId: scope.taskId,
    region: 'user_source',
    materialRole,
    canonicalPath: authorization.canonicalPath,
    contentHash,
    revision: sha256(`readable\0${contentHash}`),
  };
}

/** Scans only user-provided source regions; proposal/output/control files are never source input. */
export async function refreshInventory(scope: WorkspaceScope, previous?: InventoryResult): Promise<InventoryResult> {
  try {
    const sourceRegions = scope.regions.filter((region): region is typeof region & { readonly kind: 'user_source'; readonly materialRole: SourceMaterialRole } => region.kind === 'user_source' && region.materialRole !== undefined);
    const roles = new Set(sourceRegions.map(region => region.materialRole));
    if (roles.size < 2) return { status: 'failed', reasonCode: 'material_categories_incomplete' };
    const roots = await Promise.all(sourceRegions.map(async region => {
      const authorization = await authorizePath(scope, region.canonicalRoot, { kind: 'read', actor: 'kernel' });
      if (!authorization.allowed || authorization.region.kind !== 'user_source') throw new Error('Invalid source region');
      return realpath(region.canonicalRoot);
    }));
    const paths = (await Promise.all(roots.map(root => filesBelow(scope, root)))).flat();
    const sources = await Promise.all(paths.map(path => snapshot(scope, path)));
    const missingRole = [...roles].find(role => !sources.some(source => source.materialRole === role));
    if (missingRole) return { status: 'unreadable', reasonCode: `material_region_unreadable:${missingRole}` };
    const ordered = sources.sort((left, right) => left.canonicalPath.localeCompare(right.canonicalPath));
    const generation = nextGeneration(previous);
    return { status: 'ready', generation, sources: ordered };
  } catch (error) {
    return failureFor(error);
  }
}
