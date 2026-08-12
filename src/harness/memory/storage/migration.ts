import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { JsonlMemoryStore } from './jsonlMemoryStore.js';
import { SqliteMemoryStore } from './sqliteMemoryStore.js';

/** Result of importing the legacy JSONL source into the SQLite memory store. */
export interface JsonlMigrationResult {
  sourcePresent: boolean;
  imported: number;
  existing: number;
  skipped: boolean;
}

/**
 * Migrate a readable JSONL memory file into SQLite.
 *
 * Invalid JSONL lines stay invalid and are excluded exactly as the legacy
 * store did; their absence is never mistaken for a successful import count.
 */
export async function migrateJsonlMemoryStore(
  sourcePath: string,
  target: SqliteMemoryStore,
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
