/**
 * Skill executor tests (v0.7.0 CP6).
 *
 * Uses node:test + injection-based stubbing (stub llm.chat / browserExec).
 * Follows retry.test.ts and browserExec.test.ts stubbing pattern.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SkillDefinition } from './types.js';
import type { LlmClient, LlmResponse } from '../llm/client.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { BrowserResult } from '../platform/browser.js';

// Import executor
import { executeSkill } from './executor.js';

// Helper: stub browserExec function
const stubBrowserExec = async (command: string, args: string[]): Promise<BrowserResult> => {
  return {
    success: true,
    data: {
      origin: 'https://example.com/form',
      refs: {},
    },
  };
};
// Helper: create stub LLM client
function createStubLlm(responses: LlmResponse[]): LlmClient {
  let callIndex = 0;
  return {
    chat: async () => {
      if (callIndex >= responses.length) {
        throw new Error('Stub LLM exhausted responses');
      }
      return responses[callIndex++];
    },
  };
}

// Helper: create stub registry with a dummy tool
async function createStubRegistry(): Promise<ToolRegistry> {
  const { ToolRegistry } = await import('../tools/registry.js');
  const registry = new ToolRegistry();
  registry.register({
    name: 'fill_field',
    description: 'Fill a form field',
    kind: 'write',
    jsonSchema: {
      type: 'object',
      properties: {
        field: { type: 'string' },
        value: { type: 'string' },
      },
    },
    argsSchema: {} as any,
    handler: async (args: any) => ({ success: true }),
  });
  return registry;
}

// Helper: create minimal skill definition
function createTestSkill(urlPattern = 'https://example.com/*'): SkillDefinition {
  return {
    name: 'test_skill',
    goal: 'Submit the form',
    page_hints: {
      url_pattern: urlPattern,
      key_elements: [{ description: 'Submit button', hint: 'role=button' }],
    },
    constraints: {
      require_confirmation: [],
      forbidden_actions: [],
    },
  };
}

test('Single round success (acceptance #3)', async () => {
  const skillDef = createTestSkill();

  // Stub LLM: first call returns tool call, second call checks goal (YES)
  const llm = createStubLlm([
    {
      text: 'I will fill the field',
      toolCalls: [
        {
          id: 'call_1',
          name: 'fill_field',
          rawArguments: JSON.stringify({ field: 'name', value: 'test' }),
        },
      ],
      raw: {
        role: 'assistant',
        content: 'I will fill the field',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'fill_field', arguments: JSON.stringify({ field: 'name', value: 'test' }) },
          },
        ],
      },
    },
    {
      text: 'YES, the goal has been achieved',
      toolCalls: [],
      raw: { role: 'assistant', content: 'YES, the goal has been achieved' },
    },
  ]);

  const registry = await createStubRegistry();
  const result = await executeSkill(skillDef, { llm, registry, browserExec: stubBrowserExec });

  assert.equal(result.success, true);
  assert.equal(result.reason, 'goal_achieved');
  assert.equal(result.rounds, 1);
  assert.equal(result.history.length, 1);
  assert.equal(result.history[0].decision.toolName, 'fill_field');
});

test('Multi-round loop (acceptance #4)', async () => {
  const skillDef = createTestSkill();

  // Stub LLM: 2 tool calls, goal check fails first time, succeeds second
  const llm = createStubLlm([
    // Round 1: tool call
    {
      text: 'Fill name',
      toolCalls: [
        {
          id: 'call_1',
          name: 'fill_field',
          rawArguments: JSON.stringify({ field: 'name', value: 'Alice' }),
        },
      ],
      raw: {
        role: 'assistant',
        content: 'Fill name',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'fill_field', arguments: JSON.stringify({ field: 'name', value: 'Alice' }) },
          },
        ],
      },
    },
    // Round 1: goal check (NO)
    { text: 'NO, not done yet', toolCalls: [], raw: { role: 'assistant', content: 'NO, not done yet' } },
    // Round 2: tool call
    {
      text: 'Fill email',
      toolCalls: [
        {
          id: 'call_2',
          name: 'fill_field',
          rawArguments: JSON.stringify({ field: 'email', value: 'a@example.com' }),
        },
      ],
      raw: {
        role: 'assistant',
        content: 'Fill email',
        tool_calls: [
          {
            id: 'call_2',
            type: 'function',
            function: {
              name: 'fill_field',
              arguments: JSON.stringify({ field: 'email', value: 'a@example.com' }),
            },
          },
        ],
      },
    },
    // Round 2: goal check (YES)
    { text: 'YES, done', toolCalls: [], raw: { role: 'assistant', content: 'YES, done' } },
  ]);

  const registry = await createStubRegistry();
  const result = await executeSkill(skillDef, { llm, registry, browserExec: stubBrowserExec });

  assert.equal(result.success, true);
  assert.equal(result.reason, 'goal_achieved');
  assert.equal(result.rounds, 2);
  assert.equal(result.history.length, 2);
});

test('Tool execution failure (acceptance #5)', async () => {
  const skillDef = createTestSkill();

  // Stub LLM: returns tool call
  const llm = createStubLlm([
    {
      text: 'Fill field',
      toolCalls: [
        {
          id: 'call_1',
          name: 'fill_field',
          rawArguments: JSON.stringify({ field: 'name', value: 'test' }),
        },
      ],
      raw: {
        role: 'assistant',
        content: 'Fill field',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'fill_field', arguments: JSON.stringify({ field: 'name', value: 'test' }) },
          },
        ],
      },
    },
  ]);

  // Stub registry with failing tool
  const { ToolRegistry } = await import('../tools/registry.js');
  const registry = new ToolRegistry();
  registry.register({
    name: 'fill_field',
    description: 'Fill a form field',
    kind: 'write',
    jsonSchema: { type: 'object', properties: {} },
    argsSchema: {} as any,
    handler: async () => ({ success: false, error: 'Element not found' }),
  });

  const result = await executeSkill(skillDef, { llm, registry, browserExec: stubBrowserExec });

  assert.equal(result.success, false);
  assert.equal(result.reason, 'error');
  assert.equal(result.error, 'Element not found');
  assert.equal(result.rounds, 1);
});

test('Max rounds limit (acceptance #6)', async () => {
  const skillDef = createTestSkill();

  // Stub LLM: always returns tool call + goal not achieved
  const responses: LlmResponse[] = [];
  for (let i = 0; i < 10; i++) {
    // Tool call
    responses.push({
      text: 'Action',
      toolCalls: [
        {
          id: `call_${i}`,
          name: 'fill_field',
          rawArguments: JSON.stringify({ field: 'test', value: `${i}` }),
        },
      ],
      raw: {
        role: 'assistant',
        content: 'Action',
        tool_calls: [
          {
            id: `call_${i}`,
            type: 'function',
            function: { name: 'fill_field', arguments: JSON.stringify({ field: 'test', value: `${i}` }) },
          },
        ],
      },
    });
    // Goal check (NO)
    responses.push({ text: 'NO', toolCalls: [], raw: { role: 'assistant', content: 'NO' } });
  }

  const llm = createStubLlm(responses);
  const registry = await createStubRegistry();
  const result = await executeSkill(skillDef, { llm, registry, browserExec: stubBrowserExec }, { maxRounds: 3 });

  assert.equal(result.success, false);
  assert.equal(result.reason, 'max_rounds');
  assert.equal(result.rounds, 3);
  assert.equal(result.history.length, 3);
});

test('Execution history recording (acceptance #7)', async () => {
  const skillDef = createTestSkill();

  const llm = createStubLlm([
    {
      text: 'Action 1',
      toolCalls: [
        {
          id: 'call_1',
          name: 'fill_field',
          rawArguments: JSON.stringify({ field: 'name', value: 'Alice' }),
        },
      ],
      raw: {
        role: 'assistant',
        content: 'Action 1',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'fill_field', arguments: JSON.stringify({ field: 'name', value: 'Alice' }) },
          },
        ],
      },
    },
    { text: 'YES, done', toolCalls: [], raw: { role: 'assistant', content: 'YES, done' } },
  ]);

  const registry = await createStubRegistry();
  const result = await executeSkill(skillDef, { llm, registry, browserExec: stubBrowserExec });

  assert.equal(result.history.length, 1);
  const step = result.history[0];
  assert.equal(step.round, 1);
  assert.equal(step.pageUrl, 'https://example.com/form');
  assert.equal(step.decision.toolName, 'fill_field');
  assert.deepEqual(step.decision.args, { field: 'name', value: 'Alice' });
  assert.equal(step.result.success, true);
  assert.ok(step.timestamp > 0);
});

test('URL pattern mismatch (acceptance #2)', async () => {
  const skillDef = createTestSkill('https://other.com/*');

  // browserExec stub returns https://example.com (mismatch)
  const llm = createStubLlm([]);
  const registry = await createStubRegistry();
  const result = await executeSkill(skillDef, { llm, registry });

  assert.equal(result.success, false);
  assert.equal(result.reason, 'error');
  assert.match(result.error!, /does not match/);
  assert.equal(result.rounds, 0);
});
