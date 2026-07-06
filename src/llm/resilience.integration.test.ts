import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent, type AgentUI } from '../agent/loop.js';
import type { ToolCall } from '../agent/types.js';
import { MockProductStore } from '../mock/mockProductStore.js';
import { MockOrderStore } from '../mock/mockOrderStore.js';
import { buildRegistry } from '../tools/index.js';
import { OperationLog, type OperationLogEntry } from '../logging/operationLog.js';
import {
  RetryThenSuccessClient,
  AlwaysRetryableClient,
  AuthErrorClient,
  TimeoutClient,
} from '../llm/stubClients.js';
import type { LlmClient } from '../llm/client.js';
import type { SessionStore } from '../session/sessionStore.js';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { makeDefaultPolicy } from '../agent/policy.js';
import { RejectStreak } from '../agent/rejectStreak.js';
import type { RiskThresholds } from '../agent/gate.js';

const RELAXED_THRESHOLDS: RiskThresholds = {
  priceDropHighPct: 9,
  priceDropGatePct: 9,
  stockChangeHighPct: 9,
};

/** 内存会话存储桩：本套韧性测不落真盘，仅满足 SessionStore 契约。 */
class MemorySessionStore implements SessionStore {
  async exists(): Promise<boolean> {
    return false;
  }
  async load(): Promise<ChatCompletionMessageParam[] | null> {
    return null;
  }
  async list() { return []; }
  async loadById() { return null; }
  async create() { return { id: 'stub' }; }
  async append(_messages: ChatCompletionMessageParam[]): Promise<void> {}
  async archive(): Promise<void> {}
}

/** 收集 UI 事件 + 暴露重试次数，验收 2–6 用。 */
function collectUI(): AgentUI & { events: string[]; retries: number } {
  const events: string[] = [];
  const state = { retries: 0 };
  return {
    events,
    get retries() {
      return state.retries;
    },
    onAssistantText: (t) => events.push(`text:${t}`),
    onAssistantTextDelta: (d) => events.push(`delta:${d}`),
    onToolCall: (n, a) => events.push(`call:${n}:${JSON.stringify(a)}`),
    onToolResult: (n, s) => events.push(`result:${n}:${s}`),
    onRetry: (i) => {
      state.retries++;
      events.push(`retry:${i.attempt}/${i.max}`);
    },
    onNotice: (t) => events.push(`notice:${t}`),
  };
}

function call(id: string, name: string, args: unknown): ToolCall {
  return { id, name, rawArguments: JSON.stringify(args) };
}

async function setup(llm: LlmClient, ask: () => Promise<string> = async () => 'y') {
  const store = new MockProductStore();
  await store.load();
  const dir = await mkdtemp(join(tmpdir(), 'resilience-'));
  const logPath = join(dir, 'ops.jsonl');
  const log = new OperationLog(logPath);
  const ui = collectUI();
  const agent = new Agent({
    llm,
    registry: buildRegistry(0.3),
    stores: { product: store, order: new MockOrderStore() },
    log,
    ask,
    ui,
    maxRounds: 10,
    sessionStore: new MemorySessionStore(),
    budget: Number.POSITIVE_INFINITY,
    minKeepTurns: 2,
    charsPerToken: 4,
    policy: makeDefaultPolicy(false),
    thresholds: RELAXED_THRESHOLDS,
    rejectStreak: new RejectStreak(2),
  });
  const readLog = async (): Promise<OperationLogEntry[]> => {
    try {
      const raw = await readFile(logPath, 'utf-8');
      return raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
  const cleanup = () => rm(dir, { recursive: true, force: true });
  return { store, agent, ui, readLog, cleanup };
}

test('验收2/6：限流后自愈，重试只在 LLM 阶段，写操作只生效一次', async () => {
  // 前 2 次 429，第 3 次成功返回一个改价 write toolCall。
  const llm = new RetryThenSuccessClient(2, null, [
    call('c1', 'update_price', { productId: 'SKU12345', newPrice: 49 }),
  ]);
  const { agent, store, ui, readLog, cleanup } = await setup(llm);
  await agent.runTurn(agent.createSession(), 'change SKU12345 to 49');

  // 用户看到了重试进度（NF-4.1）。
  assert.equal(ui.retries, 2);
  // LLM 请求被调用 4 次：首轮 2 失败 + 1 成功投递 toolCall，次轮 1 次文字收尾。
  assert.equal(llm.totalCalls, 4);
  // 写操作只生效一次：价格变为 49，日志恰好一条 executed（NF-1.1）。
  assert.equal((await store.get('SKU12345'))!.price, 49);
  const logs = await readLog();
  assert.equal(logs.length, 1);
  assert.equal(logs[0].status, 'executed');
  await cleanup();
});

test('验收3：持续失败，重试上限后明确失败、含类别、不崩', async () => {
  const { agent, ui, cleanup } = await setup(new AlwaysRetryableClient());
  const r = await agent.runTurn(agent.createSession(), 'do something');
  assert.equal(r.stopReason, 'error');
  // 提示含类别（retryable）。
  assert.ok(ui.events.some((e) => e.includes('notice:') && e.includes('retryable')));
  await cleanup();
});

test('验收4：鉴权失败即时失败，不无谓重试', async () => {
  const llm = new AuthErrorClient();
  const { agent, ui, cleanup } = await setup(llm);
  const r = await agent.runTurn(agent.createSession(), 'do something');
  assert.equal(r.stopReason, 'error');
  assert.equal(ui.retries, 0); // 不重试
  assert.equal(llm.calls, 1); // 只调一次
  assert.ok(ui.events.some((e) => e.includes('auth')));
  await cleanup();
});

test('验收5：超时被处理，归可重试类，不无限挂起', async () => {
  const { agent, ui, cleanup } = await setup(new TimeoutClient());
  const r = await agent.runTurn(agent.createSession(), 'do something');
  assert.equal(r.stopReason, 'error'); // 重试耗尽后明确失败
  assert.ok(ui.retries > 0); // 走了重试路径
  await cleanup();
});

test('验收6/NF-1.3：写前注入 LLM 失败，store 零变更', async () => {
  const { agent, store, cleanup } = await setup(new AlwaysRetryableClient());
  const before = (await store.get('SKU12345'))!.price;
  await agent.runTurn(agent.createSession(), 'change price to 1');
  // store 未被触达（失败在 LLM 阶段，根本没走到工具执行）。
  assert.equal((await store.get('SKU12345'))!.price, before);
  await cleanup();
});

test('验收6/NF-1.2：流式拼出的 write toolCall 经确认节点，取消则零变更', async () => {
  const llm = new RetryThenSuccessClient(0, null, [
    call('c1', 'update_price', { productId: 'SKU12345', newPrice: 1 }),
  ]);
  // ask 返回 'n' → 取消。
  const { agent, store, readLog, cleanup } = await setup(llm, async () => 'n');
  await agent.runTurn(agent.createSession(), 'change SKU12345 to 1');
  assert.equal((await store.get('SKU12345'))!.price, 59); // 不变
  const logs = await readLog();
  assert.equal(logs[0].status, 'cancelled');
  await cleanup();
});
