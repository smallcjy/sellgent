import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { authorizePath } from './scope.js';
import type { SourceSnapshot, WorkspaceScope } from './types.js';

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Creates a content/state revision; metadata such as mtime is deliberately excluded. */
export async function createSourceSnapshot(scope: WorkspaceScope, requestedPath: string): Promise<SourceSnapshot> {
  const authorization = await authorizePath(scope, requestedPath, { kind: 'read', actor: 'kernel' });
  if (!authorization.allowed || authorization.region.kind !== 'user_source') throw new Error('Source path is outside its authorized region');
  const content = await readFile(authorization.canonicalPath);
  const contentHash = sha256(content);
  return {
    sourceId: sha256(`${scope.taskId}\0user_source\0${authorization.canonicalPath}`),
    taskId: scope.taskId,
    region: 'user_source',
    materialRole: 'fact_material',
    canonicalPath: authorization.canonicalPath,
    contentHash,
    revision: sha256(`readable\0${contentHash}`),
  };
}
