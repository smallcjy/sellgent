import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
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
