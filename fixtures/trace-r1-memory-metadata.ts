/**
 * R1 memory metadata schema-migration trace.
 *
 * Run:
 *   MEMORY_DIR=memory/r0 npx tsx fixtures/trace-r1-memory-metadata.ts
 *
 * It reconstructs the pre-migration SQLite schema in /tmp from the R0 JSONL,
 * so the 3,000-record corpus and its source remain untouched.
 */

import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { JsonlMemoryStore } from '../src/harness/memory/storage/jsonlMemoryStore.js';
import { migrateJsonlMemoryStore } from '../src/harness/memory/storage/migration.js';
import { SqliteMemoryStore } from '../src/harness/memory/storage/sqliteMemoryStore.js';

const sourceRoot = resolve(process.env.MEMORY_DIR ?? join(process.cwd(), 'memory', 'r0'));

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function count(db: DatabaseSync, sql: string, ...params: Array<string | number | null>): number {
  const row = db.prepare(sql).get(...params);
  const value = row?.count;
  if (typeof value !== 'number') throw new Error(`Expected count from: ${sql}`);
  return value;
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'sellgent-r1-memory-'));
  const databasePath = join(root, 'memory.sqlite');
  const jsonlPath = join(sourceRoot, 'memories.jsonl');

  // Build exactly the R1-A memory table in /tmp. Keeping the old schema in
  // this fixture means it remains replayable after a developer has already
  // opened their real R0 database and upgraded it.
  const entries = await new JsonlMemoryStore(jsonlPath).all();
  const legacy = new DatabaseSync(databasePath);
  legacy.exec(`
    CREATE TABLE memory_entries (
      sequence INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,
      origin TEXT NOT NULL,
      account TEXT,
      text TEXT NOT NULL,
      trigger TEXT,
      learned_at TEXT NOT NULL,
      times_seen INTEGER NOT NULL,
      success_count INTEGER NOT NULL,
      failure_count INTEGER NOT NULL,
      route_goal TEXT,
      route_path TEXT,
      route_landmarks TEXT,
      route_captured_at TEXT
    );
    CREATE INDEX memory_entries_scope_order
      ON memory_entries(origin, kind, account, learned_at DESC, sequence ASC);
    CREATE TABLE memory_imports (
      source_path TEXT PRIMARY KEY,
      content_hash TEXT NOT NULL,
      imported_at TEXT NOT NULL
    );
  `);
  const insertLegacy = legacy.prepare(
    `INSERT INTO memory_entries(
      id, kind, origin, account, text, trigger, learned_at, times_seen,
      success_count, failure_count, route_goal, route_path, route_landmarks, route_captured_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const entry of entries) {
    insertLegacy.run(
      entry.id,
      entry.kind,
      entry.origin,
      entry.account ?? null,
      entry.text,
      entry.trigger ?? null,
      entry.learnedAt,
      entry.timesSeen,
      entry.successCount,
      entry.failureCount,
      entry.route?.goal ?? null,
      entry.route?.path ?? null,
      entry.route ? JSON.stringify(entry.route.landmarks) : null,
      entry.route?.capturedAt ?? null,
    );
  }

  const oldColumns = legacy.prepare('PRAGMA table_info(memory_entries)').all();
  assert(!oldColumns.some((column) => column.name === 'content_hash'), 'Trace requires an R1 pre-metadata SQLite schema.');
  const legacyCount = count(legacy, 'SELECT count(*) AS count FROM memory_entries');
  const scopes = legacy
    .prepare(`SELECT DISTINCT origin, account FROM memory_entries WHERE account IS NOT NULL ORDER BY origin, account`)
    .all()
    .map((row) => {
      if (typeof row.origin !== 'string' || typeof row.account !== 'string') {
        throw new Error('R0 memory scope is malformed.');
      }
      return { origin: row.origin, account: row.account };
    });
  assert(scopes.length > 0, 'No account-scoped R0 memory was found.');
  const legacyRecallIds = new Map(
    scopes.map((scope) => [
      `${scope.origin}\n${scope.account}`,
      legacy
        .prepare(
          `SELECT id FROM memory_entries
           WHERE origin = ?
             AND kind <> 'route'
             AND (kind = 'site_knowledge' OR account = ?)
             AND (success_count + failure_count < 3 OR failure_count * 2 < success_count + failure_count)
           ORDER BY learned_at DESC, sequence ASC
           LIMIT 8`,
        )
        .all(scope.origin, scope.account)
        .map((row) => row.id),
    ]),
  );
  legacy.close();

  const store = new SqliteMemoryStore(databasePath);
  const migrated = await migrateJsonlMemoryStore(jsonlPath, store);
  assert((await store.all()).length === 3_000, 'Schema migration did not preserve all 3,000 R0 records.');
  for (const scope of scopes) {
    const expected = legacyRecallIds.get(`${scope.origin}\n${scope.account}`)!;
    const actual = (await store.recall(scope.origin, scope.account, 8)).map((entry) => entry.id);
    assert(actual.join(',') === expected.join(','), `Schema migration changed recall ordering for ${scope.account}.`);
  }

  const upgraded = new DatabaseSync(databasePath);
  assert(count(upgraded, `SELECT count(*) AS count FROM memory_entries WHERE length(content_hash) <> 64`) === 0, 'Some rows lack content hashes.');
  assert(count(upgraded, `SELECT count(*) AS count FROM memory_entries WHERE provenance_kind <> 'jsonl'`) === 0, 'Some R0 rows lack JSONL lineage.');
  assert(count(upgraded, `SELECT count(*) AS count FROM memory_entries WHERE provenance_source <> ?`, jsonlPath) === 0, 'Some R0 rows point at the wrong JSONL source.');
  assert(count(upgraded, `SELECT count(*) AS count FROM memory_entries WHERE index_status <> 'ready'`) === 0, 'Some rows are not ready for retrieval.');
  upgraded.close();

  const runtimeOrigin = 'https://trace.example';
  const runtimeAccount = 'trace-account';
  await store.remember({
    kind: 'route',
    origin: runtimeOrigin,
    account: runtimeAccount,
    text: 'Open the old trace route.',
    route: {
      goal: 'Open trace route',
      path: '/old',
      landmarks: [{ role: 'heading', name: 'Old trace page' }],
      capturedAt: '2026-08-09T00:00:00.000Z',
    },
  });
  const runtimeDb = new DatabaseSync(databasePath);
  const firstRuntime = runtimeDb.prepare(`SELECT content_hash FROM memory_entries WHERE origin = ?`).get(runtimeOrigin);
  assert(firstRuntime && typeof firstRuntime.content_hash === 'string', 'Runtime memory was not written with a content hash.');
  runtimeDb.close();
  await store.remember({
    kind: 'route',
    origin: runtimeOrigin,
    account: runtimeAccount,
    text: 'Open the updated trace route.',
    route: {
      goal: 'Open trace route',
      path: '/updated',
      landmarks: [{ role: 'heading', name: 'Updated trace page' }],
      capturedAt: '2026-08-09T00:01:00.000Z',
    },
  });
  const updatedRuntimeDb = new DatabaseSync(databasePath);
  const updatedRuntime = updatedRuntimeDb
    .prepare(`SELECT content_hash, provenance_kind, provenance_source, index_status FROM memory_entries WHERE origin = ?`)
    .get(runtimeOrigin);
  assert(updatedRuntime && updatedRuntime.content_hash !== firstRuntime.content_hash, 'Route update did not refresh its content hash.');
  assert(updatedRuntime.provenance_kind === 'runtime' && updatedRuntime.provenance_source === 'runtime://memory-store', 'Runtime memory has the wrong provenance.');
  assert(updatedRuntime.index_status === 'ready', 'Runtime memory is not ready for retrieval.');
  updatedRuntimeDb.close();

  const restarted = new SqliteMemoryStore(databasePath);
  const repeated = await migrateJsonlMemoryStore(jsonlPath, restarted);
  assert(repeated.skipped, 'Second JSONL migration was not a no-op.');
  assert((await restarted.all()).length === legacyCount + 1, 'Restart changed the migrated or runtime record count.');
  for (const scope of scopes) {
    const expected = legacyRecallIds.get(`${scope.origin}\n${scope.account}`)!;
    const actual = (await restarted.recall(scope.origin, scope.account, 8)).map((entry) => entry.id);
    assert(actual.join(',') === expected.join(','), `Restart changed recall ordering for ${scope.account}.`);
  }

  console.log(JSON.stringify({ legacyCount, scopes: scopes.length, migrated, repeated, restartStable: true }));
}

await main();
