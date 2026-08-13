/**
 * R2-2 SQLite ingestion trace.
 *
 * Starts with a hand-built R1 bootstrap SQLite database, then proves the R2
 * migration writes structural chunks, quarantines malformed Markdown, rebuilds
 * damage, and invalidates vectors when a source changes.
 */
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeStore } from '../src/harness/memory/knowledge/knowledgeStore.js';

const sourceKnowledge = resolve(process.cwd(), 'memory', 'knowledge');
const targetName = '定价器知识文档';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'sellgent-r2-ingestion-'));
  const databasePath = join(root, 'memory.sqlite');
  try {
    await cp(sourceKnowledge, join(root, 'knowledge'), { recursive: true });
    await writeFile(
      join(root, 'knowledge', 'bad-yaml.md'),
      '---\nsource: [unterminated\n---\n\n# Broken document\n',
      'utf8',
    );
    await writeFile(
      join(root, 'knowledge', 'missing-source.md'),
      '---\nowner: trace\n---\n\n# Missing source\n',
      'utf8',
    );

    await buildR1BootstrapDatabase(root, databasePath);
    const store = new KnowledgeStore(root, databasePath);
    const db = new DatabaseSync(databasePath);
    db.exec('PRAGMA foreign_keys = ON');

    const migrated = await store.ensureDerivedIndexes();
    assert(migrated.documents === 1, 'A malformed document entered the ready catalogue.');
    assert(migrated.chunks > 1, 'The real long document remained a single bootstrap chunk.');
    assert(migrated.rebuilt, 'The R1 bootstrap index was not rebuilt as R2 chunks.');

    const chunkColumns = db.prepare('PRAGMA table_info(knowledge_chunks)').all().map((row) => row.name);
    for (const column of ['heading_path', 'context_before', 'context_after']) {
      assert(chunkColumns.includes(column), `SQLite migration did not add ${column}.`);
    }
    const chunks = db
      .prepare(
        `SELECT c.id, c.ordinal, c.body, c.index_text, c.heading_path, c.context_before, c.context_after,
                c.content_hash, c.index_hash, c.chunker_version, c.token_count,
                d.name, d.provenance_source, d.last_changed
         FROM knowledge_chunks c JOIN knowledge_documents d ON d.id = c.document_id
         WHERE d.name = ? ORDER BY c.ordinal ASC`,
      )
      .all(targetName);
    assert(
      chunks.length === migrated.chunks,
      `The real document chunk count disagrees with index state: ${chunks.length} !== ${migrated.chunks}.`,
    );
    assert(
      chunks.every((row) =>
        row.chunker_version === 'markdown-structure-v2' &&
        typeof row.heading_path === 'string' && JSON.parse(row.heading_path).length > 0 &&
        typeof row.index_text === 'string' && row.index_text.startsWith('Document: 定价器知识文档') &&
        !row.body.startsWith('Document: ') && typeof row.content_hash === 'string' &&
        typeof row.index_hash === 'string' && row.content_hash !== row.index_hash && row.token_count <= 640,
      ),
      'A structural chunk is missing metadata, contextual indexing text, or a valid hash contract.',
    );
    assert(
      chunks.some((row) => row.context_before.length > 0) && chunks.some((row) => row.context_after.length > 0),
      'Chunk adjacency context was not persisted.',
    );

    const errors = db
      .prepare(
        `SELECT d.name, d.index_error, count(c.id) AS chunks
         FROM knowledge_documents d LEFT JOIN knowledge_chunks c ON c.document_id = d.id
         WHERE d.index_status = 'error' GROUP BY d.id ORDER BY d.name`,
      )
      .all();
    assert(errors.length === 2, 'Both malformed knowledge documents should be diagnosed.');
    assert(
      errors.every((row) => typeof row.index_error === 'string' && row.index_error.length > 0 && row.chunks === 0),
      'A malformed document kept a searchable chunk or lost its diagnostic.',
    );
    assert((await store.listKnowledge()).map((doc) => doc.name).join(',') === targetName, 'Catalogue exposed an invalid document.');

    const repeated = await store.ensureDerivedIndexes();
    assert(!repeated.rebuilt && repeated.generation === migrated.generation, 'Healthy R2 index was not idempotent.');

    const damaged = chunks[0];
    db.prepare('DELETE FROM knowledge_chunks WHERE id = ?').run(damaged.id);
    const repaired = await store.ensureDerivedIndexes();
    assert(repaired.rebuilt && repaired.chunks === migrated.chunks, 'A deleted R2 chunk was not rebuilt.');

    const vectorChunk = db.prepare(`SELECT id FROM knowledge_chunks ORDER BY id ASC LIMIT 1`).get() as { id: string };
    const model = store.registerEmbeddingModel({
      provider: 'fixture',
      model: 'dense-test',
      dimensions: 3,
      version: '1',
      normalization: 'l2',
    });
    store.storeEmbedding(vectorChunk.id, model, new Float32Array([0.2, 0.3, 0.4]));
    assert(store.loadCompatibleEmbedding(vectorChunk.id)?.length === 3, 'Fixture embedding was not readable.');

    const targetPath = join(root, 'knowledge', `${targetName}.md`);
    await writeFile(targetPath, `${await readFile(targetPath, 'utf8')}\n\nR2 ingestion trace marker.\n`, 'utf8');
    const changed = await store.syncKnowledge();
    const afterChange = await store.ensureDerivedIndexes();
    const retainedVectors = db.prepare('SELECT count(*) AS count FROM chunk_embeddings WHERE chunk_id = ?').get(vectorChunk.id);
    assert(changed.changedSources === 1 && !afterChange.rebuilt, 'A one-document update was not isolated.');
    assert(store.loadCompatibleEmbedding(vectorChunk.id) === undefined && retainedVectors.count === 0, 'Changed chunks retained an old vector.');

    db.close();
    const restarted = new KnowledgeStore(root, databasePath);
    const afterRestart = await restarted.ensureDerivedIndexes();
    assert(!afterRestart.rebuilt && afterRestart.chunks === migrated.chunks, 'Restart rebuilt a healthy R2 index.');

    console.log(JSON.stringify({
      migrated,
      diagnostics: errors.map((row) => row.name),
      repeated,
      repaired,
      changed,
      afterChange,
      afterRestart,
      restartStable: true,
    }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function buildR1BootstrapDatabase(root: string, databasePath: string): Promise<void> {
  const filePath = join(root, 'knowledge', `${targetName}.md`);
  const [content, details] = await Promise.all([readFile(filePath, 'utf8'), stat(filePath)]);
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  assert(match, 'The R2 source document has no frontmatter.');
  const source = /^source:\s*(.+)$/m.exec(match[1])?.[1]?.trim();
  assert(source, 'The R2 source document has no source field.');
  const body = content.slice(match[0].length).trim();
  const relativePath = `knowledge/${targetName}.md`;
  const id = hash(`knowledge:${relativePath}`);
  const contentHash = hash(content);
  const sourceDigest = hash(`${id}:${contentHash}`);
  const lastChanged = details.mtime.toISOString().slice(0, 10);
  const db = new DatabaseSync(databasePath);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE knowledge_documents (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      relative_path TEXT NOT NULL UNIQUE,
      provenance_source TEXT,
      last_changed TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      index_status TEXT NOT NULL,
      index_error TEXT,
      indexed_generation INTEGER NOT NULL
    );
    CREATE TABLE knowledge_chunks (
      id TEXT PRIMARY KEY,
      document_id TEXT NOT NULL REFERENCES knowledge_documents(id) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL,
      body TEXT NOT NULL,
      index_text TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      index_hash TEXT NOT NULL,
      chunker_version TEXT NOT NULL,
      token_count INTEGER NOT NULL,
      UNIQUE(document_id, chunker_version, ordinal)
    );
    CREATE TABLE retrieval_index_state (
      component TEXT PRIMARY KEY,
      format_version TEXT NOT NULL,
      config_hash TEXT NOT NULL,
      source_digest TEXT NOT NULL,
      generation INTEGER NOT NULL,
      status TEXT NOT NULL,
      index_error TEXT,
      updated_at TEXT NOT NULL
    );
  `);
  db.prepare(
    `INSERT INTO knowledge_documents(
      id, name, relative_path, provenance_source, last_changed, content_hash,
      index_status, index_error, indexed_generation
    ) VALUES (?, ?, ?, ?, ?, ?, 'ready', NULL, 1)`,
  ).run(id, targetName, relativePath, source, lastChanged, contentHash);
  db.prepare(
    `INSERT INTO knowledge_chunks(
      id, document_id, ordinal, body, index_text, content_hash, index_hash, chunker_version, token_count
    ) VALUES (?, ?, 0, ?, ?, ?, ?, 'bootstrap-whole-v1', ?)`,
  ).run(hash(`${id}:bootstrap-whole-v1:0`), id, body, body, hash(body), hash(body), Math.ceil(body.length / 4));
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO retrieval_index_state(
      component, format_version, config_hash, source_digest, generation, status, index_error, updated_at
    ) VALUES ('knowledge-sources', 'markdown-source-v1', 'frontmatter-source-v1', ?, 1, 'ready', NULL, ?)`,
  ).run(sourceDigest, now);
  db.prepare(
    `INSERT INTO retrieval_index_state(
      component, format_version, config_hash, source_digest, generation, status, index_error, updated_at
    ) VALUES ('knowledge-chunks', 'bootstrap-whole-v1', 'body-v1', ?, 1, 'ready', NULL, ?)`,
  ).run(sourceDigest, now);
  db.close();
}

await main();
