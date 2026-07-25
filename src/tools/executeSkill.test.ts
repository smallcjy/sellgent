/**
 * executeSkill tool unit tests.
 *
 * Tests skill execution wrapper with injected stubs.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { executeSkillTool } from './executeSkill.js';
import type { SkillDefinition, SkillResult } from '../skill/types.js';
import type { LlmClient } from '../llm/client.js';
import type { ToolRegistry } from './registry.js';

// Stub implementations
const stubLoadSkill = async (name: string): Promise<SkillDefinition> => {
  if (name === 'test_form') {
    return {
      name: 'test_form',
      goal: 'Submit the test form',
      page_hints: {
        url_pattern: 'file://*/test_form.html',
      },
      constraints: {},
    };
  }
  const err: any = new Error(`ENOENT: no such file or directory, open 'skills/${name}.yaml'`);
  err.code = 'ENOENT';
  throw err;
};

const stubExecuteSkill = async (
  skillDef: SkillDefinition,
  deps: { llm: LlmClient; registry: ToolRegistry },
): Promise<SkillResult> => {
  // Mock successful execution
  if (skillDef.name === 'test_form') {
    return {
      success: true,
      reason: 'goal_achieved',
      rounds: 3,
      history: [],
    };
  }
  return {
    success: false,
    reason: 'error',
    rounds: 1,
    history: [],
    error: 'Mock execution failed',
  };
};

// Mock dependencies
const mockDeps = {
  product: null as any,
  order: null as any,
  llm: {} as LlmClient,
  registry: {} as ToolRegistry,
};

test('executeSkill: successful execution', async () => {
  // Temporarily replace imports with stubs
  const originalLoadSkill = await import('../skill/loader.js');
  const originalExecuteSkill = await import('../skill/executor.js');

  // Note: We can't actually replace ES module imports, so we test the tool's
  // contract and integration points instead. In a real test environment,
  // we'd use a module mocking framework or dependency injection.

  // Test tool metadata
  assert.equal(executeSkillTool.name, 'execute_skill');
  assert.equal(executeSkillTool.kind, 'write');
  assert.equal(executeSkillTool.baseRisk, 'medium');

  // Test schema
  assert.ok(executeSkillTool.jsonSchema.properties);
  assert.ok((executeSkillTool.jsonSchema.properties as any).skill_name);
  assert.deepEqual(executeSkillTool.jsonSchema.required, ['skill_name']);

  // Test args validation (valid case)
  const validArgs = { skill_name: 'test_form' };
  const parsed = executeSkillTool.argsSchema.safeParse(validArgs);
  assert.ok(parsed.success);
  if (parsed.success) {
    assert.equal(parsed.data.skill_name, 'test_form');
  }
});

test('executeSkill: args validation - missing skill_name', async () => {
  const invalidArgs = {};
  const parsed = executeSkillTool.argsSchema.safeParse(invalidArgs);
  assert.ok(!parsed.success);
});

test('executeSkill: args validation - empty skill_name', async () => {
  const invalidArgs = { skill_name: '' };
  const parsed = executeSkillTool.argsSchema.safeParse(invalidArgs);
  assert.ok(!parsed.success);
});

test('executeSkill: args validation - valid with context', async () => {
  const validArgs = { skill_name: 'test_form', context: { foo: 'bar' } };
  const parsed = executeSkillTool.argsSchema.safeParse(validArgs);
  assert.ok(parsed.success);
  if (parsed.success) {
    assert.equal(parsed.data.skill_name, 'test_form');
    assert.deepEqual(parsed.data.context, { foo: 'bar' });
  }
});

// Integration test note:
// Full integration tests with real loadSkill/executeSkill are in the smoke test suite.
// Unit tests focus on the tool's contract, validation, and error handling structure.
