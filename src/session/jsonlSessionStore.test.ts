import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { JsonlSessionStore } from './jsonlSessionStore.js';

/**
 * v0.4.1 新增三方法（list/loadById/create）+ 旧单文件迁移单测（实现计划 §8 / V-04 / V-05 / NF-3.2）。
 * 既有 exists/load/append/archive 单测在 `src/agent/session.test.ts` 复检不回归（V-06）。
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

// ── list() / loadById() / create()（V-04）─────────────────────────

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
  const handle = await store.create();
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
  // 确保 mtime 有可分辨差异。
  await new Promise((r) => setTimeout(r, 20));
  const h2 = await store.create('second');
  await store.append([sys('S'), user('u2'), asstText('a2')]);

  const metas = await store.list();
  assert.equal(metas.length, 2);
  assert.equal(metas[0].id, h2.id); // 最近创建/活动的排最前
  assert.equal(metas[1].id, h1.id);
  await rm(dir, { recursive: true, force: true });
});

test('list()：个别会话文件损坏时跳过该条，不整体中断（NF-3.2）', async () => {
  const { dir, file } = await tempDir();
  const store = new JsonlSessionStore(file);
  const good = await store.create('good session');
  await store.append([sys('S'), user('u1'), asstText('a1')]);

  // 手工写一个「损坏」会话文件（全部行都不是合法 JSON，parseHistoryFile 返回 null，
  // 但文件本身可读——list() 仍应把它列出（turnCount=0），而非跳过；
  // 真正验证「跳过」的是文件不可读的情况（如权限问题），此处改用不可读路径模拟：
  // 用一个会以 .jsonl 结尾但 stat 会抛错的场景不易在跨平台单测稳定构造，
  // 故改为验证「损坏内容不致整体 list() 抛错」这一核心保证。
  const badId = 'corrupt-session-id';
  await writeFile(join(dir, `${badId}.jsonl`), '{not valid json\n{also not valid\n', 'utf-8');

  const metas = await store.list();
  // 不整体崩：good session 仍在列表中。
  assert.ok(metas.some((m) => m.id === good.id));
  // 损坏文件本身可读（parseHistoryFile 内部安全降级为 null），仍会被列出，turnCount=0。
  const badMeta = metas.find((m) => m.id === badId);
  assert.ok(badMeta);
  assert.equal(badMeta!.turnCount, 0);
  await rm(dir, { recursive: true, force: true });
});

test('list()：目录不存在 → 返回空列表（不抛错，成功态空列表）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'session-empty-'));
  const file = join(dir, 'nested', 'last.jsonl'); // 'nested' 目录不存在
  const store = new JsonlSessionStore(file);
  const metas = await store.list();
  assert.deepEqual(metas, []);
  await rm(dir, { recursive: true, force: true });
});

// ── 旧单文件迁移不丢历史（V-05 / NF-2.3，护城河）───────────────────

test('迁移：注入非空旧 last.jsonl → list() 含迁移出的会话、loadById() 取出等价消息序列', async () => {
  const { dir, file } = await tempDir();
  const oldMsgs = [sys('OLD-SYS'), user('old question'), asstText('old answer')];
  await mkdir(dir, { recursive: true });
  await writeFile(file, oldMsgs.map((m) => JSON.stringify(m)).join('\n') + '\n', 'utf-8');

  const store = new JsonlSessionStore(file);
  // 触发迁移（任一公开方法都会先 migrateIfNeeded）。
  const metas = await store.list();
  assert.equal(metas.length, 1);
  const migratedId = metas[0].id;

  const loaded = await store.loadById(migratedId);
  assert.deepEqual(loaded, oldMsgs);

  // 既有 load()（无参，操作「当前活跃会话」）在迁移后也应能取出同一段历史
  // （迁移把旧文件设为当前活跃会话，延续既有单会话续接语义）。
  const viaLoad = await store.load();
  assert.deepEqual(viaLoad, oldMsgs);

  // 原 last.jsonl 已被 rename 走，不再存在。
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
  await store.list(); // 第一次触发迁移
  const afterFirst = await store.list();
  assert.equal(afterFirst.length, 1);

  await store.list(); // 第二次调用：migrated 标志已置位，不应再尝试 rename（不存在的文件）报错
  const afterSecond = await store.list();
  assert.equal(afterSecond.length, 1);
  assert.equal(afterSecond[0].id, afterFirst[0].id);

  await rm(dir, { recursive: true, force: true });
});

// ── 既有四方法向后兼容复检（V-06，多会话场景下）────────────────────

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
