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

test('an LLM YES cannot bypass a governed verification failure', async () => {
  const managed = browser();
  let goalChecks = 0;
  const result = await executeSkill(skill, {
    browserSession: managed as any,
    registry: { toOpenAITools: () => [] } as any,
    llm: { chat: async () => ++goalChecks === 1
      ? { toolCalls: [{ name: 'click_element', rawArguments: '{"element_description":"Submit"}' }], text: '' }
      : { toolCalls: [], text: 'YES' } } as any,
    executionService: { execute: async () => ({ status: 'failed', reason: 'external_state_not_achieved', content: 'external_state_not_achieved', governedOutcome: { status: 'failure', actionId: 'action-1', evidenceId: 'evidence-1', reasonCode: 'external_state_not_achieved' } }) } as any,
    runId: 'governed-evidence-failure',
  });
  assert.equal(result.success, false);
  assert.equal(result.reason, 'failed');
  assert.equal(goalChecks, 1);
});

test('unknown Skill outcome never replays the action', async () => {
  const managed = browser();
  let executions = 0;
  const result = await executeSkill(skill, {
    browserSession: managed as any,
    registry: { toOpenAITools: () => [] } as any,
    llm: { chat: async () => ({ toolCalls: [{ name: 'click_element', rawArguments: '{"element_description":"Submit"}' }], text: '' }) } as any,
    executionService: { execute: async () => { executions++; return { status: 'unknown', reason: 'transport_unknown', content: 'The operation outcome is unknown. Do not retry automatically.' }; } } as any,
    runId: 'unknown-no-replay',
  });
  assert.equal(executions, 1);
  assert.equal(result.success, false);
  assert.equal(result.reason, 'unknown');
  assert.match(result.error ?? '', /Do not retry automatically/);
});

test('recovery-required Skill outcome closes the current cycle', async () => {
  const managed = browser();
  let executions = 0;
  const result = await executeSkill(skill, {
    browserSession: managed as any,
    registry: { toOpenAITools: () => [] } as any,
    llm: { chat: async () => ({ toolCalls: [{ name: 'click_element', rawArguments: '{"element_description":"Submit"}' }], text: '' }) } as any,
    executionService: { execute: async () => { executions++; return { status: 'recovery_required', reason: 'control_state_invalid', detail: 'browser_control_state_invalid', content: 'browser_control_state_invalid' }; } } as any,
    runId: 'recovery-closed-cycle',
  });
  assert.equal(executions, 1);
  assert.equal(result.success, false);
  assert.equal(result.reason, 'recovery_required');
});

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
  assert.equal(managed.activations, 3);
  assert.equal(managed.observations, 3);
  assert.deepEqual(seen.map((entry) => entry.runId), ['turn-identity']);
});

test('in-memory Skill definitions provide semantic hints and constraints to planning', async () => {
  const managed = browser();
  const inMemorySkill: SkillDefinition = {
    name: 'in-memory',
    goal: 'Submit the form',
    page_hints: {
      url_pattern: 'https://example.test/*',
      key_elements: [{ description: 'Submit control', hint: 'the control that sends the completed form' }],
    },
    constraints: {
      require_confirmation: ['click_element'],
      runtime_inputs: [{ name: 'customer_name', purpose: 'identify the customer for the submission', sensitivity: 'personal_or_business' }],
    },
  };
  const prompts: any[] = [];
  let chats = 0;
  const result = await executeSkill(inMemorySkill, {
    browserSession: managed as any,
    registry: { toOpenAITools: () => [] } as any,
    llm: { chat: async (messages: any[]) => {
      prompts.push(messages);
      return ++chats === 1
        ? { toolCalls: [{ name: 'click_element', rawArguments: '{"element_description":"Submit control"}' }], text: '' }
        : { toolCalls: [], text: 'YES' };
    } } as any,
    executionService: { execute: async () => ({ status: 'executed', content: '{}' }) } as any,
    runId: 'in-memory-run',
  });

  assert.equal(result.success, true);
  assert.match(prompts[0][0].content, /Submit control/);
  assert.match(prompts[0][0].content, /click_element/);
  assert.match(prompts[0][0].content, /customer_name/);
});

test('Skill execution observes fresh page state after a successful action before goal checking', async () => {
  let observations = 0;
  const managed = browser();
  const originalObserve = managed.observe.bind(managed);
  managed.observe = async (_permit: unknown, signal?: AbortSignal) => {
    const page = await originalObserve(_permit, signal);
    observations++;
    return { ...page, refs: { state: observations >= 3 ? 'submitted' : 'before-submit' } };
  };
  const goalObservations: string[] = [];
  let chats = 0;
  const result = await executeSkill(skill, {
    browserSession: managed as any,
    registry: { toOpenAITools: () => [] } as any,
    llm: { chat: async (messages: any[]) => {
      if (++chats === 1) return { toolCalls: [{ name: 'click_element', rawArguments: '{"element_description":"Submit"}' }], text: '' };
      goalObservations.push(messages[1].content);
      return { toolCalls: [], text: 'YES' };
    } } as any,
    executionService: { execute: async () => ({ status: 'executed', content: '{}' }) } as any,
    runId: 'fresh-goal-run',
  });

  assert.equal(result.success, true);
  assert.equal(managed.observations, 3);
  assert.match(goalObservations[0], /submitted/);
});

test('Skill execution replans from the post-action observation', async () => {
  let observations = 0;
  const managed = browser();
  const originalObserve = managed.observe.bind(managed);
  managed.observe = async (_permit: unknown, signal?: AbortSignal) => {
    const page = await originalObserve(_permit, signal);
    observations++;
    return { ...page, refs: { state: observations >= 3 ? 'submitted' : 'before-submit' } };
  };
  const plannerObservations: string[] = [];
  let chats = 0;
  let goalChecks = 0;
  const result = await executeSkill(skill, {
    browserSession: managed as any,
    registry: { toOpenAITools: () => [] } as any,
    llm: { chat: async (messages: any[]) => {
      const systemPrompt = messages[0].content as string;
      if (systemPrompt.startsWith('You are checking')) return { toolCalls: [], text: ++goalChecks === 2 ? 'YES' : 'NO' };
      if (++chats === 1) return { toolCalls: [{ name: 'click_element', rawArguments: '{"element_description":"Submit"}' }], text: '' };
      plannerObservations.push(systemPrompt);
      return { toolCalls: [{ name: 'click_element', rawArguments: '{"element_description":"Confirm"}' }], text: '' };
    } } as any,
    executionService: { execute: async () => ({ status: 'executed', content: '{}' }) } as any,
    runId: 'fresh-replan-run',
  });

  assert.equal(result.success, true);
  assert.equal(managed.observations, 5);
  assert.match(plannerObservations[0], /submitted/);
});

test('target correction returns the revised authoring preview and never continues the old action', async () => {
  const managed = browser();
  let executions = 0;
  const result = await executeSkill(skill, {
    browserSession: managed as any,
    registry: { toOpenAITools: () => [] } as any,
    llm: { chat: async () => ({ toolCalls: [{ name: 'click_element', rawArguments: '{"element_description":"Submit"}' }], text: '' }) } as any,
    executionService: { execute: async () => {
      executions++;
      return { status: 'authoring_corrected', correction: 'Use the final submit button.', content: 'corrected', authoring: { status: 'candidate_ready', candidate: { candidateId: 'candidate-1', revision: 2 }, preview: 'Name: submit-form' } };
    } } as any,
    runId: 'correction-run',
  });
  assert.equal(executions, 1);
  assert.equal(result.success, false);
  assert.equal(result.authoring?.status, 'candidate_ready');
  assert.equal(result.authoring?.revision, 2);
  assert.match(result.error ?? '', /original action was not executed/);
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
