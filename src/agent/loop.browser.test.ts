import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { Agent } from './loop.js';
import type { LlmClient, LlmResponse } from '../llm/client.js';
import { ToolRegistry } from '../tools/registry.js';
import { RejectStreak } from './rejectStreak.js';
import { NoopTraceSink } from '../trace/types.js';

class SequenceLlm implements LlmClient {
  private index = 0;
  constructor(private readonly responses: LlmResponse[]) {}
  async chat(): Promise<LlmResponse> { return this.responses[this.index++]; }
}

test('a successful browser tool followed by an assistant summary completes the turn', async () => {
  const registry = new ToolRegistry();
  const toolCall = { id: 'call-1', name: 'navigate_to', rawArguments: '{"url":"https://www.baidu.com"}' };
  const llm = new SequenceLlm([
    {
      text: null,
      toolCalls: [toolCall],
      raw: { role: 'assistant', content: null, tool_calls: [{ id: toolCall.id, type: 'function', function: { name: toolCall.name, arguments: toolCall.rawArguments } }] } as ChatCompletionMessageParam,
    },
    {
      text: 'Baidu is open.',
      toolCalls: [],
      raw: { role: 'assistant', content: 'Baidu is open.' },
    },
  ]);
  const persisted: ChatCompletionMessageParam[][] = [];
  const agent = new Agent({
    llm,
    registry,
    stores: { product: null as never, order: null as never },
    log: { append: async () => {} } as never,
    ask: async () => '',
    ui: {
      onAssistantText: () => {}, onAssistantTextDelta: () => {}, onToolCall: () => {},
      onToolResult: () => {}, onRetry: () => {}, onNotice: () => {},
    },
    maxRounds: 3,
    sessionStore: { append: async (messages: ChatCompletionMessageParam[]) => { persisted.push(messages); } } as never,
    budget: 100_000,
    minKeepTurns: 1,
    charsPerToken: 4,
    policy: { decide: () => 'auto_approve' } as never,
    thresholds: { priceDropHighPct: 10, priceDropGatePct: 20, stockChangeHighPct: 50 },
    rejectStreak: new RejectStreak(3),
    trace: new NoopTraceSink(),
    executionService: {
      execute: async (request: unknown) => {
        const result = {
          status: 'executed',
          content: '{"success":true,"url":"https://www.baidu.com"}',
          browserOutcome: { status: 'completed', reason: 'completed' },
        };
        return Array.isArray(request) ? request.map(() => result) : result;
      },
    } as never,
  });

  const result = await agent.runTurn(agent.createSession(), 'Open Baidu');

  assert.deepEqual(result, {
    stopReason: 'completed',
    browserOutcome: { status: 'completed', reason: 'completed' },
  });
  assert.equal(persisted.length, 1);
});
