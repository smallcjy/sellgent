import assert from 'node:assert/strict';
import { test } from 'node:test';
import { executeSkill } from './executor.js';
import type { SkillDefinition } from './types.js';

const skill: SkillDefinition = {
  name: 'test', goal: 'Submit the form', page_hints: { url_pattern: 'https://example.test/*' }, constraints: {},
};

function browser() {
  let activations = 0;
  let observations = 0;
  return {
    get activations() { return activations; },
    get observations() { return observations; },
    async ensureReady(signal?: AbortSignal) { if (signal?.aborted) throw new Error('aborted'); },
    activateAgent() { activations++; },
    issueAgentActionPermit() { return { sessionId: 'session', generation: 0, purpose: 'agent_action' as const }; },
    async observe(_permit: unknown, signal?: AbortSignal) {
      if (signal?.aborted) throw new Error('aborted');
      observations++;
      return { complete: true, url: 'https://example.test/form', refs: {} };
    },
  };
}

test('skill orchestration preserves its run identity and supports repeated observation activation', async () => {
  const managed = browser();
  const seen: Array<{ runId: string; signal?: AbortSignal }> = [];
  let chats = 0;
  const result = await executeSkill(skill, {
    browserSession: managed as any,
    registry: { toOpenAITools: () => [] } as any,
    llm: { chat: async () => ++chats === 1
      ? { toolCalls: [{ name: 'click_element', rawArguments: '{"element_description":"Submit"}' }], text: '' }
      : { toolCalls: [], text: 'YES' } } as any,
    executionService: { execute: async (request: any) => {
      seen.push({ runId: request.runId, signal: request.signal });
      return { status: 'executed', content: '{}' };
    } } as any,
    runId: 'turn-identity',
  });

  assert.equal(result.success, true);
  assert.equal(managed.activations, 2);
  assert.equal(managed.observations, 2);
  assert.deepEqual(seen.map((entry) => entry.runId), ['turn-identity']);
});

test('skill cancellation stops observation, coordination, and subsequent action', async () => {
  const managed = browser();
  const controller = new AbortController();
  let executions = 0;
  const result = await executeSkill(skill, {
    browserSession: managed as any,
    registry: { toOpenAITools: () => [] } as any,
    llm: { chat: async () => { controller.abort(); return { toolCalls: [{ name: 'click_element', rawArguments: '{}' }], text: '' }; } } as any,
    executionService: { execute: async () => { executions++; return { status: 'executed', content: '{}' }; } } as any,
    runId: 'turn-identity', signal: controller.signal,
  });

  assert.equal(result.success, false);
  assert.match(result.error ?? '', /cancelled/);
  assert.equal(executions, 0);
  assert.equal(managed.observations, 2);
});
