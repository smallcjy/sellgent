import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listSkillsImpl } from './listSkills.js';

test('should list Skills with name and goal', async () => {
  const mockReaddir = async () => ['test_form.yaml', 'another_skill.yaml'];
  const mockLoader = async (name: string) => ({
    name,
    goal: name === 'test_form' ? 'Submit the test form' : 'Another goal',
  });

  const result = await listSkillsImpl('skills/', mockReaddir, mockLoader);

  assert.match(result, /Available Skills:/);
  assert.match(result, /test_form: Submit the test form/);
  assert.match(result, /another_skill: Another goal/);
});

test('should handle empty skills directory', async () => {
  const mockReaddir = async () => [];
  const mockLoader = async () => ({ name: '', goal: '' });

  const result = await listSkillsImpl('skills/', mockReaddir, mockLoader);

  assert.match(result, /No Skills available/);
  assert.match(result, /empty/);
});

test('should handle non-existent skills directory', async () => {
  const mockReaddir = async () => {
    const err = new Error('ENOENT') as NodeJS.ErrnoException;
    err.code = 'ENOENT';
    throw err;
  };
  const mockLoader = async () => ({ name: '', goal: '' });

  const result = await listSkillsImpl('skills/', mockReaddir, mockLoader);

  assert.match(result, /No Skills available/);
  assert.match(result, /does not exist/);
});

test('should gracefully handle individual Skill load failure', async () => {
  const mockReaddir = async () => ['good.yaml', 'bad.yaml'];
  const mockLoader = async (name: string) => {
    if (name === 'bad') {
      throw new Error('Invalid YAML syntax');
    }
    return { name, goal: 'Good skill goal' };
  };

  const result = await listSkillsImpl('skills/', mockReaddir, mockLoader);

  assert.match(result, /good: Good skill goal/);
  assert.match(result, /bad \(failed to load: Invalid YAML syntax\)/);
});

test('should filter only .yaml files', async () => {
  const mockReaddir = async () => ['skill1.yaml', 'readme.md', 'skill2.yaml', 'config.json'];
  const mockLoader = async (name: string) => ({ name, goal: `${name} goal` });

  const result = await listSkillsImpl('skills/', mockReaddir, mockLoader);

  assert.match(result, /skill1: skill1 goal/);
  assert.match(result, /skill2: skill2 goal/);
  assert.doesNotMatch(result, /readme/);
  assert.doesNotMatch(result, /config/);
});
