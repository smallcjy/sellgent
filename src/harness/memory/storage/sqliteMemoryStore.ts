import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { JsonlMigrationResult } from './migrationTypes.js';
import type { MemoryEntry, MemoryStore, NewMemoryEntry, RouteDetail } from './memoryStore.js';
import { normalizeMemoryText } from './storagePolicy.js';

const DEFAULT_RECALL_LIMIT = 8;

interface MemoryLineage {
  kind: 'runtime' | 'jsonl' | 'legacy';
  source: string;
  contentHash?: string;
  importedAt?: string;
}

const RUNTIME_MEMORY_LINEAGE: MemoryLineage = {
  kind: 'runtime',
  source: 'runtime://memory-store',
};

/**
 * Local SQLite implementation of the memory store.
 *
 * JSONL remains readable for migration, but this store is the runtime source
 * of truth. The public MemoryStore boundary stays unchanged: Kernel and CLI
 * continue to ask for memories, never for SQL rows or database files.
 *
 * Retrieval indexes may share this database file, but are managed through a
 * separate MemorySearchIndex implementation.
 */
export class SqliteMemoryStore implements MemoryStore {
  private readonly db: DatabaseSync;

  constructor(filePath: string) {
    mkdirSync(dirname(filePath), { recursive: true });
    this.db = new DatabaseSync(filePath);
    this.db.exec(`
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS memory_entries (
        sequence INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL CHECK (kind IN ('site_knowledge', 'working_strategy', 'route')),
        origin TEXT NOT NULL,
        account TEXT,
        text TEXT NOT NULL CHECK (trim(text) <> ''),
        trigger TEXT,
        content_hash TEXT NOT NULL,
        provenance_kind TEXT NOT NULL CHECK (provenance_kind IN ('runtime', 'jsonl', 'legacy')),
        provenance_source TEXT NOT NULL,
        provenance_content_hash TEXT,
        provenance_imported_at TEXT,
        index_status TEXT NOT NULL CHECK (index_status IN ('ready', 'error')),
        index_error TEXT,
        learned_at TEXT NOT NULL,
        times_seen INTEGER NOT NULL CHECK (times_seen >= 1),
        success_count INTEGER NOT NULL CHECK (success_count >= 0),
        failure_count INTEGER NOT NULL CHECK (failure_count >= 0),
        route_goal TEXT,
        route_path TEXT,
        route_landmarks TEXT,
        route_captured_at TEXT,
        CHECK (kind <> 'site_knowledge' OR account IS NULL),
        CHECK (
          kind <> 'route' OR (
            route_goal IS NOT NULL AND trim(route_goal) <> '' AND
            route_path IS NOT NULL AND trim(route_path) <> '' AND
            route_landmarks IS NOT NULL AND
            route_captured_at IS NOT NULL AND trim(route_captured_at) <> ''
          )
        )
      );

      CREATE INDEX IF NOT EXISTS memory_entries_scope_order
        ON memory_entries(origin, kind, account, learned_at DESC, sequence ASC);

      CREATE TABLE IF NOT EXISTS memory_imports (
        source_path TEXT PRIMARY KEY,
        content_hash TEXT NOT NULL,
        imported_at TEXT NOT NULL
      );
    `);
    this.ensureColumn('memory_entries', 'content_hash', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('memory_entries', 'provenance_kind', "TEXT NOT NULL DEFAULT 'legacy'");
    this.ensureColumn('memory_entries', 'provenance_source', "TEXT NOT NULL DEFAULT 'legacy://sqlite'");
    this.ensureColumn('memory_entries', 'provenance_content_hash', 'TEXT');
    this.ensureColumn('memory_entries', 'provenance_imported_at', 'TEXT');
    this.ensureColumn('memory_entries', 'index_status', "TEXT NOT NULL DEFAULT 'ready'");
    this.ensureColumn('memory_entries', 'index_error', 'TEXT');
    this.backfillMemoryMetadata();
  }

  async remember(entry: NewMemoryEntry): Promise<void> {
    this.transaction(() => {
      const existing = this.readAll();
      const duplicate = existing.find((candidate) =>
        candidate.kind === entry.kind &&
        candidate.origin === entry.origin &&
        candidate.account === entry.account &&
        (entry.kind === 'route'
          ? normalizeMemoryText(candidate.route?.goal ?? '') === normalizeMemoryText(entry.route?.goal ?? '')
          : normalizeMemoryText(candidate.text) === normalizeMemoryText(entry.text)),
      );

      const now = new Date().toISOString();
      if (duplicate && entry.kind === 'route') {
        this.db
          .prepare(
            `UPDATE memory_entries
             SET text = ?, route_goal = ?, route_path = ?, route_landmarks = ?,
                 route_captured_at = ?, times_seen = ?, learned_at = ?
             WHERE id = ?`,
          )
          .run(
            entry.text,
            entry.route?.goal ?? '',
            entry.route?.path ?? '',
            JSON.stringify(entry.route?.landmarks ?? []),
            entry.route?.capturedAt ?? '',
            duplicate.timesSeen + 1,
            now,
            duplicate.id,
          );
        this.refreshMemoryMetadata(duplicate.id);
        return;
      }

      if (duplicate) {
        this.db
          .prepare('UPDATE memory_entries SET times_seen = ?, learned_at = ? WHERE id = ?')
          .run(duplicate.timesSeen + 1, now, duplicate.id);
        return;
      }

      const sibling = existing.find(
        (candidate) =>
          entry.kind === 'working_strategy' &&
          candidate.kind === 'working_strategy' &&
          candidate.origin === entry.origin &&
          candidate.account !== entry.account &&
          normalizeMemoryText(candidate.text) === normalizeMemoryText(entry.text),
      );

      if (sibling && entry.kind === 'working_strategy') {
        this.db
          .prepare(
            `UPDATE memory_entries
             SET kind = 'site_knowledge', account = NULL, times_seen = ?, learned_at = ?
             WHERE id = ?`,
          )
          .run(sibling.timesSeen + 1, now, sibling.id);
        this.refreshMemoryMetadata(sibling.id);
        return;
      }

      this.insert({
        id: randomUUID(),
        ...entry,
        learnedAt: now,
        timesSeen: 1,
        successCount: 0,
        failureCount: 0,
      });
    });
  }

  async recall(
    origin: string,
    account: string | undefined,
    limit = DEFAULT_RECALL_LIMIT,
  ): Promise<MemoryEntry[]> {
    return this.read(
      `SELECT * FROM memory_entries
       WHERE origin = ?
         AND index_status = 'ready'
         AND kind <> 'route'
         AND (kind = 'site_knowledge' OR (? IS NOT NULL AND account = ?))
         AND (
           success_count + failure_count < 3 OR
           failure_count * 2 < success_count + failure_count
         )
       ORDER BY learned_at DESC, sequence ASC
       LIMIT ?`,
      origin,
      account ?? null,
      account ?? null,
      limit,
    );
  }

  async routes(origin: string, account: string | undefined): Promise<MemoryEntry[]> {
    if (!account) return [];
    return this.read(
      `SELECT * FROM memory_entries
       WHERE origin = ?
         AND index_status = 'ready'
         AND kind = 'route'
         AND account = ?
         AND (
           success_count + failure_count < 3 OR
           failure_count * 2 < success_count + failure_count
         )
       ORDER BY learned_at DESC, sequence ASC`,
      origin,
      account,
    );
  }

  async all(): Promise<MemoryEntry[]> {
    return this.readAll();
  }

  async forget(id: string): Promise<boolean> {
    return this.transaction(() => {
      const result = this.db.prepare('DELETE FROM memory_entries WHERE id = ?').run(id);
      return Number(result.changes) > 0;
    });
  }

  async markOutcome(id: string, success: boolean): Promise<void> {
    this.transaction(() => {
      this.db
        .prepare(
          success
            ? 'UPDATE memory_entries SET success_count = success_count + 1 WHERE id = ?'
            : 'UPDATE memory_entries SET failure_count = failure_count + 1 WHERE id = ?',
        )
        .run(id);
    });
  }

  /**
   * Import a JSONL snapshot once per content hash. Existing UUIDs are never
   * overwritten: after cutover SQLite may contain new runtime memories that
   * are intentionally absent from the old JSONL file.
   */
  importLegacyJsonl(
    sourcePath: string,
    contentHash: string,
    entries: readonly MemoryEntry[],
  ): JsonlMigrationResult {
    const prior = this.db
      .prepare('SELECT content_hash FROM memory_imports WHERE source_path = ?')
      .get(sourcePath);
    if (prior?.content_hash === contentHash) {
      this.adoptLegacyJsonlLineage(sourcePath, contentHash, entries);
      return { sourcePresent: true, imported: 0, existing: 0, skipped: true };
    }

    return this.transaction(() => {
      let imported = 0;
      let existing = 0;
      const importedAt = new Date().toISOString();
      const lineage: MemoryLineage = {
        kind: 'jsonl',
        source: sourcePath,
        contentHash,
        importedAt,
      };
      for (const entry of entries) {
        const result = this.insert(entry, true, lineage);
        if (Number(result.changes) > 0) imported++;
        else existing++;
      }
      this.adoptLegacyJsonlLineage(sourcePath, contentHash, entries);
      this.db
        .prepare(
          `INSERT INTO memory_imports(source_path, content_hash, imported_at)
           VALUES (?, ?, ?)
           ON CONFLICT(source_path) DO UPDATE SET
             content_hash = excluded.content_hash,
             imported_at = excluded.imported_at`,
        )
        .run(sourcePath, contentHash, importedAt);
      return { sourcePresent: true, imported, existing, skipped: false };
    });
  }

  private insert(entry: MemoryEntry, ignoreConflict = false, lineage = RUNTIME_MEMORY_LINEAGE) {
    const route = entry.route;
    return this.db
      .prepare(
        `INSERT ${ignoreConflict ? 'OR IGNORE ' : ''}INTO memory_entries(
          id, kind, origin, account, text, trigger, content_hash,
          provenance_kind, provenance_source, provenance_content_hash, provenance_imported_at,
          index_status, index_error, learned_at, times_seen,
          success_count, failure_count, route_goal, route_path, route_landmarks, route_captured_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        entry.kind,
        entry.origin,
        entry.account ?? null,
        entry.text,
        entry.trigger ?? null,
        memoryContentHash(entry),
        lineage.kind,
        lineage.source,
        lineage.contentHash ?? null,
        lineage.importedAt ?? null,
        entry.learnedAt,
        entry.timesSeen,
        entry.successCount,
        entry.failureCount,
        route?.goal ?? null,
        route?.path ?? null,
        route ? JSON.stringify(route.landmarks) : null,
        route?.capturedAt ?? null,
      );
  }

  /** Fill metadata added after the initial SQLite cutover without rewriting records. */
  private backfillMemoryMetadata(): void {
    const rows = this.db
      .prepare(
        `SELECT * FROM memory_entries
         WHERE content_hash = '' OR provenance_kind = '' OR provenance_source = '' OR index_status = ''`,
      )
      .all();
    if (rows.length === 0) return;
    this.transaction(() => {
      for (const row of rows) {
        const id = stringField(row, 'id');
        try {
          const entry = this.toEntry(row);
          this.db
            .prepare(
              `UPDATE memory_entries SET
                 content_hash = ?,
                 provenance_kind = CASE WHEN provenance_kind = '' THEN 'legacy' ELSE provenance_kind END,
                 provenance_source = CASE WHEN provenance_source = '' THEN 'legacy://sqlite' ELSE provenance_source END,
                 index_status = 'ready',
                 index_error = NULL
               WHERE id = ?`,
            )
            .run(memoryContentHash(entry), id);
        } catch (error) {
          this.db
            .prepare(`UPDATE memory_entries SET index_status = 'error', index_error = ? WHERE id = ?`)
            .run(error instanceof Error ? error.message : 'Memory metadata could not be reconstructed.', id);
        }
      }
    });
  }

  private adoptLegacyJsonlLineage(
    sourcePath: string,
    contentHash: string,
    entries: readonly MemoryEntry[],
  ): void {
    if (entries.length === 0) return;
    const importedAt = new Date().toISOString();
    const update = this.db.prepare(
      `UPDATE memory_entries SET
         provenance_kind = 'jsonl',
         provenance_source = ?,
         provenance_content_hash = ?,
         provenance_imported_at = ?
       WHERE id = ? AND provenance_kind = 'legacy'`,
    );
    for (const entry of entries) update.run(sourcePath, contentHash, importedAt, entry.id);
  }

  private refreshMemoryMetadata(id: string): void {
    const row = this.db.prepare('SELECT * FROM memory_entries WHERE id = ?').get(id);
    if (!row) return;
    try {
      const entry = this.toEntry(row);
      this.db
        .prepare(`UPDATE memory_entries SET content_hash = ?, index_status = 'ready', index_error = NULL WHERE id = ?`)
        .run(memoryContentHash(entry), id);
    } catch (error) {
      this.db
        .prepare(`UPDATE memory_entries SET index_status = 'error', index_error = ? WHERE id = ?`)
        .run(error instanceof Error ? error.message : 'Memory metadata could not be refreshed.', id);
    }
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all();
    if (columns.some((row) => stringField(row, 'name') === column)) return;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  private readAll(): MemoryEntry[] {
    return this.read('SELECT * FROM memory_entries ORDER BY learned_at DESC, sequence ASC');
  }

  private read(sql: string, ...params: Array<string | number | null>): MemoryEntry[] {
    return this.db.prepare(sql).all(...params).map((row) => this.toEntry(row));
  }

  private toEntry(row: Record<string, unknown>): MemoryEntry {
    const kind = stringField(row, 'kind') as MemoryEntry['kind'];
    const base: MemoryEntry = {
      id: stringField(row, 'id'),
      kind,
      origin: stringField(row, 'origin'),
      ...(nullableStringField(row, 'account') ? { account: nullableStringField(row, 'account')! } : {}),
      text: stringField(row, 'text'),
      ...(nullableStringField(row, 'trigger') ? { trigger: nullableStringField(row, 'trigger')! } : {}),
      learnedAt: stringField(row, 'learned_at'),
      timesSeen: numberField(row, 'times_seen'),
      successCount: numberField(row, 'success_count'),
      failureCount: numberField(row, 'failure_count'),
    };

    if (kind !== 'route') return base;
    const landmarks = parseLandmarks(nullableStringField(row, 'route_landmarks'));
    return {
      ...base,
      route: {
        goal: stringField(row, 'route_goal'),
        path: stringField(row, 'route_path'),
        landmarks,
        capturedAt: stringField(row, 'route_captured_at'),
      },
    };
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}

/**
 * Hash precisely the fields that change the evidence a retriever may see.
 * Usage counters and timestamps affect ranking/recency, not the content of a
 * memory, so they deliberately do not invalidate a future vector or chunk.
 */
function memoryContentHash(entry: MemoryEntry): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        id: entry.id,
        kind: entry.kind,
        origin: entry.origin,
        account: entry.account ?? null,
        text: entry.text,
        trigger: entry.trigger ?? null,
        route: entry.route
          ? {
              goal: entry.route.goal,
              path: entry.route.path,
              landmarks: entry.route.landmarks,
              capturedAt: entry.route.capturedAt,
            }
          : null,
      }),
    )
    .digest('hex');
}

/** Read a required text column from a row written by SqliteMemoryStore itself. */
function stringField(row: Record<string, unknown>, name: string): string {
  const value = row[name];
  if (typeof value !== 'string') {
    throw new Error(`SQLite memory row is missing ${name}.`);
  }
  return value;
}

/** Read an optional text column from a SQLite result row. */
function nullableStringField(row: Record<string, unknown>, name: string): string | undefined {
  const value = row[name];
  return typeof value === 'string' ? value : undefined;
}

/** SQLite returns numbers here, but preserve an explicit failure for a corrupt file. */
function numberField(row: Record<string, unknown>, name: string): number {
  const value = row[name];
  const number = typeof value === 'bigint' ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isFinite(number)) {
    throw new Error(`SQLite memory row is missing ${name}.`);
  }
  return number;
}

/** A malformed route is unsafe to recall, so a corrupt SQLite file fails closed. */
function parseLandmarks(raw: string | undefined): RouteDetail['landmarks'] {
  if (!raw) throw new Error('SQLite route row is missing landmarks.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('SQLite route row has invalid landmarks.');
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    !parsed.every(
      (landmark) =>
        typeof landmark?.role === 'string' &&
        typeof landmark?.name === 'string' &&
        landmark.name.trim() !== '',
    )
  ) {
    throw new Error('SQLite route row has invalid landmarks.');
  }
  return parsed as RouteDetail['landmarks'];
}
