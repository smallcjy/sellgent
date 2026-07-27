import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { PathAuthorization, WorkspaceOperation, WorkspaceRegion, WorkspaceScope } from './types.js';

function isInside(root: string, candidate: string): boolean {
  const difference = relative(root, candidate);
  return difference === '' || (!difference.startsWith(`..${sep}`) && difference !== '..' && !isAbsolute(difference));
}

async function canonicalExistingParent(path: string): Promise<string> {
  let current = path;
  const suffix: string[] = [];
  while (true) {
    try {
      await lstat(current);
      return resolve(await realpath(current), ...suffix.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = resolve(current, '..');
      if (parent === current) throw error;
      suffix.push(current.slice(parent.length).replace(/^[\\/]+/, ''));
      current = parent;
    }
  }
}

async function pathForms(requestedPath: string): Promise<{ lexical: string; canonical: string }> {
  const lexical = resolve(requestedPath);
  try {
    return { lexical, canonical: await realpath(lexical) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { lexical, canonical: await canonicalExistingParent(lexical) };
  }
}

function matchingRegion(scope: WorkspaceScope, forms: readonly string[]): WorkspaceRegion | undefined {
  const matches = scope.regions.filter(region => forms.every(form => isInside(region.canonicalRoot, form)));
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Confines a request to one semantic region using lexical, canonical, and
 * existing-parent canonical paths. Source bytes are data only; this method
 * never reads, interprets, or executes them.
 */
export async function authorizePath(scope: WorkspaceScope, requestedPath: string, operation: WorkspaceOperation): Promise<PathAuthorization> {
  try {
    const forms = await pathForms(requestedPath);
    if (!isInside(scope.root, forms.lexical) || !isInside(scope.root, forms.canonical)) {
      return { allowed: false, reasonCode: 'outside_workspace' };
    }
    const region = matchingRegion(scope, [forms.lexical, forms.canonical]);
    if (!region) return { allowed: false, reasonCode: 'outside_region' };
    if (region.kind === 'user_source' && operation.kind !== 'read') {
      return { allowed: false, reasonCode: 'user_source_read_only' };
    }
    if (region.kind === 'system_control' && operation.actor !== 'kernel') {
      return { allowed: false, reasonCode: 'kernel_only' };
    }
    return { allowed: true, region, canonicalPath: forms.canonical };
  } catch (error) {
    return { allowed: false, reasonCode: (error as NodeJS.ErrnoException).code === 'EACCES' ? 'path_unreadable' : 'path_resolution_failed' };
  }
}
