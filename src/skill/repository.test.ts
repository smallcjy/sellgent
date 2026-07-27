import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SkillRepository, assertSafeSkillName, confinedSkillPath } from './repository.js';

const definition = { name: 'submit-form', goal: 'Submit the completed form', page_hints: { url_pattern: 'https://example.test/*' }, constraints: {} };

test('SkillRepository confines names and discovers only verified entries', async () => {
  for (const name of ['../escape', 'CON', 'with_underscore', 'a'.repeat(65)]) assert.throws(() => assertSafeSkillName(name));
  const dir = await mkdtemp(join(tmpdir(), 'sellgent-skills-'));
  assert.throws(() => confinedSkillPath(dir, '../escape'));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'unverified.yaml'), 'name: unverified\ngoal: Read it\npage_hints:\n  url_pattern: https://example.test/*\nconstraints: {}\n');
  const repository = new SkillRepository(dir);
  assert.deepEqual(await repository.list(), []);
  await assert.rejects(() => repository.load('unverified'), /not found/);
  const saved = await repository.save(definition);
  assert.deepEqual(await repository.list(), [{ name: 'submit-form', goal: 'Submit the completed form' }]);
  assert.equal((await repository.load('submit-form')).name, 'submit-form');
  await assert.rejects(() => repository.save(definition), /conflict/);
  await repository.save(definition, { expectedContentHash: saved.contentHash });
});

test('SkillRepository fails closed for invalid definitions and damaged index', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sellgent-skills-'));
  const repository = new SkillRepository(dir);
  await assert.rejects(() => repository.save({ ...definition, steps: [] } as any), /Forbidden Skill field/);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, '.verified-index.json'), JSON.stringify({ version: 1, skills: [{ name: 'bad', fileName: '../bad.yaml', contentHash: 'a'.repeat(64) }] }));
  await assert.rejects(() => repository.list(), /Invalid verified Skill index entry/);
  assert.equal((await readFile(join(dir, '.verified-index.json'), 'utf-8')).includes('../bad.yaml'), true);
});

for (const phase of ['prepared', 'data-published', 'index-backup-created'] as const) {
  test(`SkillRepository restores a verified replace after restart at ${phase}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sellgent-skills-'));
    const stable = new SkillRepository(dir);
    const old = await stable.save(definition);
    const replacement = { ...definition, goal: `Recovered after ${phase}` };
    const crashing = new SkillRepository(dir, { failpoint: current => {
      if (current === phase) throw new Error('simulated crash');
    } });
    await assert.rejects(() => crashing.save(replacement, { expectedContentHash: old.contentHash }), /simulated crash/);

    const restarted = new SkillRepository(dir);
    assert.equal((await restarted.load('submit-form')).goal, definition.goal);
    assert.deepEqual(await restarted.list(), [{ name: 'submit-form', goal: definition.goal }]);
    assert.equal((await readdir(dir)).some(name => name.startsWith('.txn-')), false);
  });
}

test('SkillRepository completes an indexed replacement after a crash before cleanup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sellgent-skills-'));
  const stable = new SkillRepository(dir);
  const old = await stable.save(definition);
  const replacement = { ...definition, goal: 'Committed replacement' };
  const crashing = new SkillRepository(dir, { failpoint: phase => {
    if (phase === 'index-published') throw new Error('simulated crash');
  } });
  await assert.rejects(() => crashing.save(replacement, { expectedContentHash: old.contentHash }), /simulated crash/);

  const restarted = new SkillRepository(dir);
  assert.equal((await restarted.load('submit-form')).goal, replacement.goal);
  const current = await restarted.inspect('submit-form');
  assert.ok(current);
  await assert.rejects(() => restarted.save(definition, { expectedContentHash: old.contentHash }), /conflict/);
  await restarted.save(definition, { expectedContentHash: current.contentHash });
});

test('SkillRepository preserves the old index during a Windows-compatible index swap crash', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sellgent-skills-'));
  const repository = new SkillRepository(dir);
  await repository.save(definition);
  const before = await readFile(join(dir, '.verified-index.json'), 'utf-8');
  const crashing = new SkillRepository(dir, { failpoint: phase => {
    if (phase === 'index-backup-created') throw new Error('simulated crash');
  } });
  await assert.rejects(() => crashing.save({ name: 'other-skill', goal: 'Other goal', page_hints: definition.page_hints, constraints: {} }), /simulated crash/);

  const restarted = new SkillRepository(dir);
  assert.deepEqual(await restarted.list(), [{ name: 'submit-form', goal: definition.goal }]);
  assert.equal(await readFile(join(dir, '.verified-index.json'), 'utf-8'), before);
});

test('SkillRepository quarantines corrupt journals and fails closed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sellgent-skills-'));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, '.txn-bad.json'), '{not json');
  const repository = new SkillRepository(dir);
  await assert.rejects(() => repository.list(), /corrupt transaction journal/);
  assert.equal((await readdir(dir)).some(name => name.startsWith('.quarantine-')), true);
});
