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
 * 将可读 JSONL Memory 迁移到 SQLite。无效行沿用旧 Store 语义直接排除，不能计作成功导入。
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
