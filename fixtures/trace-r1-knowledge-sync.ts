/**
 * R1 knowledge metadata / bootstrap-chunk lifecycle trace.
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
import { TemplateStore } from '../src/memory/templateStore.js';

const sourceRoot = resolve(process.env.MEMORY_DIR ?? join(process.cwd(), 'memory', 'r0'));
const targetName = 'shopify-products-overview';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'sellgent-r1-knowledge-'));
  await cp(join(sourceRoot, 'knowledge'), join(root, 'knowledge'), { recursive: true });

  const store = new TemplateStore(root, join(root, 'memory.sqlite'));
  const initial = await store.syncKnowledge();
  assert(initial.documents === 300 && initial.chunks === 300, 'Initial sync did not index 300 documents/chunks.');
  assert(initial.changedSources === 300, 'Initial sync did not report every source as new.');

  const repeated = await store.syncKnowledge();
  assert(repeated.changedSources === 0 && repeated.deletedSources === 0, 'Repeat sync was not a no-op.');
  assert(repeated.generation === initial.generation, 'No-op sync changed the index generation.');

  const target = join(root, 'knowledge', `${targetName}.md`);
  const before = await readFile(target, 'utf8');
  await writeFile(target, `${before}\n\nR1 lifecycle trace marker.\n`, 'utf8');
  const modified = await store.syncKnowledge();
  assert(modified.changedSources === 1 && modified.deletedSources === 0, 'One document edit changed more than one source.');
  assert(modified.documents === 300 && modified.chunks === 300, 'One document edit changed corpus size.');

  await rm(target);
  const deleted = await store.syncKnowledge();
  assert(deleted.changedSources === 0 && deleted.deletedSources === 1, 'One document deletion was not isolated.');
  assert(deleted.documents === 299 && deleted.chunks === 299, 'Deleted document or its chunk remained indexed.');

  const restarted = new TemplateStore(root, join(root, 'memory.sqlite'));
  const afterRestart = await restarted.syncKnowledge();
  assert(afterRestart.changedSources === 0 && afterRestart.deletedSources === 0, 'Restart changed indexed content.');
  assert((await restarted.listKnowledge()).length === 299, 'Restart did not preserve the deletion.');
  assert((await restarted.readKnowledge(targetName)) === undefined, 'Deleted Markdown remained readable.');

  console.log(
    JSON.stringify({ initial, repeated, modified, deleted, afterRestart, restartStable: true }),
  );
}

await main();
