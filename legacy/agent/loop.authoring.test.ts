import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Agent } from './loop.js';
import { Session } from './history.js';

const secret = 'password=not-for-history-or-llm';

test('rejected sensitive input never reaches session, LLM, or trace', async () => {
  let llmCalls = 0;
  const notices: string[] = [];
  const agent = new Agent({
    llm: { async chat() { llmCalls++; throw new Error('must not run'); } },
    registry: { toOpenAITools: () => [] } as any, stores: {} as any, log: {} as any, ask: async () => '',
    ui: { onAssistantText() {}, onAssistantTextDelta() {}, onToolCall() {}, onToolResult() {}, onRetry() {}, onNotice(value) { notices.push(value); } },
    maxRounds: 1, sessionStore: { append: async () => {} } as any, budget: 1000, minKeepTurns: 1, charsPerToken: 4,
    policy: {} as any, thresholds: {} as any, rejectStreak: {} as any,
  });
  const session = Session.create('system');
  const result = await agent.runTurn(session, secret);
  assert.equal(result.stopReason, 'error');
  assert.equal(llmCalls, 0);
  assert.doesNotMatch(JSON.stringify(session.all()), /not-for-history-or-llm/);
  assert.doesNotMatch(JSON.stringify(notices), /not-for-history-or-llm/);
});
