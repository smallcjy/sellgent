import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { JsonlMemoryStore } from './jsonlMemoryStore.js';
import type { MemoryEntry } from './memoryStore.js';
import type { JsonlMigrationResult } from './migrationTypes.js';

export interface LegacyMemoryImporter {
  importLegacyJsonl(
    sourcePath: string,
    contentHash: string,
    entries: readonly MemoryEntry[],
  ): JsonlMigrationResult;
}

/**
 * Migrate a readable JSONL memory file into SQLite.
 *
 * Invalid JSONL lines stay invalid and are excluded exactly as the legacy
 * store did; their absence is never mistaken for a successful import count.
 */
export async function migrateJsonlMemoryStore(
  sourcePath: string,
  target: LegacyMemoryImporter,
): Promise<JsonlMigrationResult> {
  let raw: string;
  try {
    raw = await readFile(sourcePath, 'utf8');
  } catch {
    return { sourcePresent: false, imported: 0, existing: 0, skipped: true };
  }

  const contentHash = createHash('sha256').update(raw).digest('hex');
  const entries = await new JsonlMemoryStore(sourcePath).all();
  return target.importLegacyJsonl(sourcePath, contentHash, entries);
}
