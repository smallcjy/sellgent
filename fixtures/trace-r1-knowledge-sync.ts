/**
 * R1 knowledge metadata / chunk lifecycle trace.
 *
 * Run:
 *   MEMORY_DIR=memory/r0 npx tsx fixtures/trace-r1-knowledge-sync.ts
 *
 * The trace copies only the isolated knowledge corpus into a temporary root.
 * It never changes a user's Markdown or their runtime SQLite database.
 */

import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeStore } from '../src/harness/memory/knowledge/knowledgeStore.js';

const sourceRoot = resolve(process.env.MEMORY_DIR ?? join(process.cwd(), 'memory', 'r0'));
const targetName = 'shopify-products-overview';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'sellgent-r1-knowledge-'));
  await cp(join(sourceRoot, 'knowledge'), join(root, 'knowledge'), { recursive: true });

  const store = new KnowledgeStore(root, join(root, 'memory.sqlite'));
  const databasePath = join(root, 'memory.sqlite');
  const initialSync = await store.syncKnowledge();
  const initial = await store.ensureDerivedIndexes();
  assert(initial.documents === 300 && initial.chunks >= 300, 'Initial sync did not index every R0 document.');
  assert(initialSync.changedSources === 300, 'Initial sync did not report every source as new.');

  const repeatedSync = await store.syncKnowledge();
  const repeated = await store.ensureDerivedIndexes();
  assert(repeatedSync.changedSources === 0 && repeatedSync.deletedSources === 0, 'Repeat sync was not a no-op.');
  assert(repeated.generation === initial.generation, 'No-op sync changed the index generation.');
  assert(!repeated.rebuilt, 'Healthy derived index rebuilt instead of remaining a no-op.');

  const target = join(root, 'knowledge', `${targetName}.md`);
  const before = await readFile(target, 'utf8');
  await writeFile(target, `${before}\n\nR1 lifecycle trace marker.\n`, 'utf8');
  const modifiedSync = await store.syncKnowledge();
  const modified = await store.ensureDerivedIndexes();
  assert(modifiedSync.changedSources === 1 && modifiedSync.deletedSources === 0, 'One document edit changed more than one source.');
  assert(modified.documents === 300 && modified.chunks >= 300, 'One document edit removed indexed content.');
  assert(!modified.rebuilt, 'A valid one-document update rebuilt the whole index.');

  const db = new DatabaseSync(databasePath);
  db.exec('PRAGMA foreign_keys = ON');
  const state = db
    .prepare(`SELECT format_version, config_hash, source_digest, generation, status
              FROM retrieval_index_state WHERE component = 'knowledge-chunks'`)
    .get();
  assert(state && state.format_version === 'markdown-structure-v2', 'Chunk index has no explicit format version.');
  assert(state.status === 'ready' && typeof state.source_digest === 'string', 'Chunk index state is not queryable.');
  const sourceState = db
    .prepare(`SELECT format_version, source_digest, status
              FROM retrieval_index_state WHERE component = 'knowledge-sources'`)
    .get();
  assert(sourceState && sourceState.format_version === 'markdown-source-v1', 'Source metadata has no explicit format version.');
  assert(sourceState.status === 'ready' && typeof sourceState.source_digest === 'string', 'Source metadata state is not queryable.');

  const damaged = db
    .prepare(
      `SELECT c.id FROM knowledge_chunks c
       JOIN knowledge_documents d ON d.id = c.document_id
       WHERE d.name <> ? LIMIT 1`,
    )
    .get(targetName);
  assert(damaged && typeof damaged.id === 'string', 'No chunk was available for the damage check.');
  db.prepare('DELETE FROM knowledge_chunks WHERE id = ?').run(damaged.id);
  const repaired = await store.ensureDerivedIndexes();
  assert(repaired.rebuilt && repaired.chunks >= 300, 'Missing derived chunk was not detected and rebuilt.');

  const targetChunk = db
    .prepare(
      `SELECT c.id FROM knowledge_chunks c
       JOIN knowledge_documents d ON d.id = c.document_id
       WHERE d.name = ?`,
    )
    .get(targetName);
  assert(targetChunk && typeof targetChunk.id === 'string', 'Target chunk is missing after repair.');
  const fixtureModel = store.registerEmbeddingModel({
    provider: 'fixture',
    model: 'dense-test',
    dimensions: 3,
    version: '1',
    normalization: 'l2',
  });
  store.storeEmbedding(targetChunk.id, fixtureModel, new Float32Array([0.2, 0.3, 0.4]));
  assert(store.loadCompatibleEmbedding(targetChunk.id)?.length === 3, 'Compatible fixture vector was not readable.');
  const replacementModel = store.registerEmbeddingModel({ ...fixtureModel, version: '2' });
  assert(store.loadCompatibleEmbedding(targetChunk.id) === undefined, 'Changing embedding contract left an old vector eligible.');
  store.storeEmbedding(targetChunk.id, replacementModel, new Float32Array([0.5, 0.6, 0.7]));

  await rm(target);
  const deletedSync = await store.syncKnowledge();
  const deleted = await store.ensureDerivedIndexes();
  assert(deletedSync.changedSources === 0 && deletedSync.deletedSources === 1, 'One document deletion was not isolated.');
  assert(deleted.documents === 299 && deleted.chunks >= 299, 'Deleted document or its chunk remained indexed.');
  const retainedVectors = db.prepare('SELECT count(*) AS count FROM chunk_embeddings WHERE chunk_id = ?').get(targetChunk.id);
  assert(retainedVectors && retainedVectors.count === 0, 'Deleting a source did not cascade to its vectors.');

  db.close();
  const restarted = new KnowledgeStore(root, databasePath);
  const afterRestart = await restarted.ensureDerivedIndexes();
  assert(!afterRestart.rebuilt, 'Restart rebuilt a healthy derived index.');
  assert((await restarted.listKnowledge()).length === 299, 'Restart did not preserve the deletion.');
  assert((await restarted.readKnowledge(targetName)) === undefined, 'Deleted Markdown remained readable.');

  console.log(
    JSON.stringify({ initial, repeated, modified, repaired, deleted, afterRestart, restartStable: true }),
  );
}

await main();
