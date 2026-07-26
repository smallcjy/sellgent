import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listSkillsImpl } from './listSkills.js';

test('lists only verified Skill metadata', async () => {
  const result = await listSkillsImpl({ list: async () => [
    { name: 'test-form', goal: 'Submit the test form' },
    { name: 'another-skill', goal: 'Another goal' },
  ] } as any);
  assert.match(result, /Available Skills:/);
  assert.match(result, /test-form: Submit the test form/);
  assert.match(result, /another-skill: Another goal/);
});

test('reports an empty verified Skill repository', async () => {
  const result = await listSkillsImpl({ list: async () => [] } as any);
  assert.match(result, /No Skills available/);
  assert.match(result, /verified/);
});

test('propagates repository integrity failures', async () => {
  await assert.rejects(() => listSkillsImpl({ list: async () => { throw new Error('Invalid verified Skill index'); } } as any), /Invalid verified Skill index/);
});
