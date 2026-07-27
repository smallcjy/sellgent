import { readFile, readdir } from 'node:fs/promises';
import { extname, join } from 'node:path';

const forbiddenArtifactKeys = /^(?:workflow|workflows|steps?|state[_-]?machine|scripts?|selectors?)$/i;

export class WorkspaceArtifactValidationError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'WorkspaceArtifactValidationError'; }
}

/** Rejects executable orchestration shapes while preserving arbitrary source text as inert data. */
export function validateGovernedArtifact(value: unknown): void {
  visit(value);
}

function visit(value: unknown): void {
  if (Array.isArray(value)) { for (const item of value) visit(item); return; }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (forbiddenArtifactKeys.test(key)) throw new WorkspaceArtifactValidationError('executable_artifact_field', `Governed artifact field "${key}" is not allowed.`);
    visit(child);
  }
}

export async function scanGovernedArtifactDirectory(root: string): Promise<void> {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) { await scanGovernedArtifactDirectory(path); continue; }
    if (!['.json', '.yaml', '.yml'].includes(extname(path).toLowerCase())) continue;
    const text = await readFile(path, 'utf8');
    // Static scan intentionally targets structural keys, not command-like prose in source content.
    if (/(?:^|[,{\n]\s*)["']?(?:workflow|workflows|steps?|state[_-]?machine|scripts?|selectors?)["']?\s*:/i.test(text)) {
      throw new WorkspaceArtifactValidationError('executable_artifact_field', `Governed artifact ${entry.name} contains an executable field.`);
    }
  }
}
