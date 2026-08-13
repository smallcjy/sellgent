import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { JsonlSessionStore } from './jsonlSessionStore.js';

/**
 * 覆盖多会话所有权、旧单文件迁移和损坏 JSONL 的安全降级语义。
 * 每个案例使用独立临时目录，避免活跃会话状态和 mtime 排序相互污染。
 */

function sys(content: string): ChatCompletionMessageParam {
  return { role: 'system', content };
}
function user(content: string): ChatCompletionMessageParam {
  return { role: 'user', content };
}
function asstText(content: string): ChatCompletionMessageParam {
  return { role: 'assistant', content };
}

async function tempDir(): Promise<{ dir: string; file: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'session-multi-'));
  return { dir, file: join(dir, 'last.jsonl') };
}

test('create()：新建具名会话，list() 中可见该名字', async () => {
  const { dir, file } = await tempDir();
  const store = new JsonlSessionStore(file);
  const handle = await store.create('my session');
  assert.ok(handle.id);
  const metas = await store.list();
  assert.equal(metas.length, 1);
  assert.equal(metas[0].id, handle.id);
  assert.equal(metas[0].name, 'my session');
  assert.equal(metas[0].turnCount, 0);
  await rm(dir, { recursive: true, force: true });
});

test('create()：未传 name 时，list() 派生名取自首条 user 消息（确定性截断，不引 LLM）', async () => {
  const { dir, file } = await tempDir();
  const store = new JsonlSessionStore(file);
  await store.create();
  await store.append([sys('S'), user('look up SKU12345'), asstText('done')]);
  const metas = await store.list();
  assert.equal(metas.length, 1);
  assert.equal(metas[0].name, 'look up SKU12345');
  await rm(dir, { recursive: true, force: true });
});

test('loadById()：按 id 加载，语义同 load()（逐行容错 + 尾部不成对丢弃）', async () => {
  const { dir, file } = await tempDir();
  const store = new JsonlSessionStore(file);
  const handle = await store.create('s1');
  const msgs = [sys('S'), user('hi'), asstText('hello')];
  await store.append(msgs);
  const loaded = await store.loadById(handle.id);
  assert.deepEqual(loaded, msgs);
  await rm(dir, { recursive: true, force: true });
});

test('loadById()：找不到 id → null（安全降级，同 load() 约定）', async () => {
  const { dir, file } = await tempDir();
  const store = new JsonlSessionStore(file);
  const loaded = await store.loadById('does-not-exist');
  assert.equal(loaded, null);
  await rm(dir, { recursive: true, force: true });
});

test('list()：多个会话按 lastActiveAt（mtime）倒序返回', async () => {
  const { dir, file } = await tempDir();
  const store = new JsonlSessionStore(file);
  const h1 = await store.create('first');
  await store.append([sys('S'), user('u1'), asstText('a1')]);
  await new Promise((r) => setTimeout(r, 20));
  const h2 = await store.create('second');
  await store.append([sys('S'), user('u2'), asstText('a2')]);

  const metas = await store.list();
  assert.equal(metas.length, 2);
  assert.equal(metas[0].id, h2.id);
  assert.equal(metas[1].id, h1.id);
  await rm(dir, { recursive: true, force: true });
});

test('list()：个别会话文件损坏时跳过该条，不整体中断', async () => {
  const { dir, file } = await tempDir();
  const store = new JsonlSessionStore(file);
  const good = await store.create('good session');
  await store.append([sys('S'), user('u1'), asstText('a1')]);

  // 可读但无法解析的文件仍有可派生的文件元信息，因此保留条目并将回合数降级为 0。
  const badId = 'corrupt-session-id';
  await writeFile(join(dir, `${badId}.jsonl`), '{not valid json\n{also not valid\n', 'utf-8');

  const metas = await store.list();
  assert.ok(metas.some((m) => m.id === good.id));
  const badMeta = metas.find((m) => m.id === badId);
  assert.ok(badMeta);
  assert.equal(badMeta!.turnCount, 0);
  await rm(dir, { recursive: true, force: true });
});

test('list()：目录不存在 → 返回空列表（不抛错，成功态空列表）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'session-empty-'));
  const file = join(dir, 'nested', 'last.jsonl');
  const store = new JsonlSessionStore(file);
  const metas = await store.list();
  assert.deepEqual(metas, []);
  await rm(dir, { recursive: true, force: true });
});

test('迁移：注入非空旧 last.jsonl → list() 含迁移出的会话、loadById() 取出等价消息序列', async () => {
  const { dir, file } = await tempDir();
  const oldMsgs = [sys('OLD-SYS'), user('old question'), asstText('old answer')];
  await mkdir(dir, { recursive: true });
  await writeFile(file, oldMsgs.map((m) => JSON.stringify(m)).join('\n') + '\n', 'utf-8');

  const store = new JsonlSessionStore(file);
  const metas = await store.list();
  assert.equal(metas.length, 1);
  const migratedId = metas[0].id;

  const loaded = await store.loadById(migratedId);
  assert.deepEqual(loaded, oldMsgs);

  const viaLoad = await store.load();
  assert.deepEqual(viaLoad, oldMsgs);

  const files = await readdir(dir);
  assert.ok(!files.includes('last.jsonl'));

  await rm(dir, { recursive: true, force: true });
});

test('迁移：无旧文件（全新安装） → list() 为空、迁移 no-op', async () => {
  const { dir, file } = await tempDir();
  const store = new JsonlSessionStore(file);
  const metas = await store.list();
  assert.deepEqual(metas, []);
  await rm(dir, { recursive: true, force: true });
});

test('迁移：幂等——重复触发 migrateIfNeeded 不重复迁移（同一 store 实例内只迁一次）', async () => {
  const { dir, file } = await tempDir();
  await mkdir(dir, { recursive: true });
  await writeFile(file, JSON.stringify(sys('S')) + '\n' + JSON.stringify(user('hi')) + '\n', 'utf-8');

  const store = new JsonlSessionStore(file);
  await store.list();
  const afterFirst = await store.list();
  assert.equal(afterFirst.length, 1);

  await store.list();
  const afterSecond = await store.list();
  assert.equal(afterSecond.length, 1);
  assert.equal(afterSecond[0].id, afterFirst[0].id);

  await rm(dir, { recursive: true, force: true });
});

test('向后兼容：未调用 create() 时，append/load/exists 仍操作旧单文件路径语义', async () => {
  const { dir, file } = await tempDir();
  const store = new JsonlSessionStore(file);
  assert.equal(await store.exists(), false);
  await store.append([sys('S'), user('hi'), asstText('hello')]);
  assert.equal(await store.exists(), true);
  const loaded = await store.load();
  assert.deepEqual(loaded, [sys('S'), user('hi'), asstText('hello')]);
  await rm(dir, { recursive: true, force: true });
});
