import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { createKernel, Kernel, type KernelDeps } from './kernel.js';
import { Agent, type AgentUI } from '../agent/loop.js';
import type { LlmClient, LlmResponse } from '../llm/client.js';
import type { ToolCall } from '../agent/types.js';
import { MockProductStore } from '../mock/mockProductStore.js';
import { MockOrderStore } from '../mock/mockOrderStore.js';
import { buildRegistry } from '../tools/index.js';
import { OperationLog, type OperationLogEntry } from '../logging/operationLog.js';
import type { SessionStore } from '../session/sessionStore.js';
import { makeDefaultPolicy } from '../agent/policy.js';
import { RejectStreak } from '../agent/rejectStreak.js';
import type { RiskThresholds } from '../agent/gate.js';
import type { TraceSink } from '../trace/types.js';

/** spec 默认阈值（用于触发分级 / 硬门）。 */
const DEFAULT_THRESHOLDS: RiskThresholds = {
  priceDropHighPct: 0.5,
  priceDropGatePct: 0.7,
  stockChangeHighPct: 0.5,
};

class MemorySessionStore implements SessionStore {
  appended: ChatCompletionMessageParam[] = [];
  private prev: ChatCompletionMessageParam[] | null = null;
  archived = 0;
  constructor(prev?: ChatCompletionMessageParam[]) {
    this.prev = prev ?? null;
  }
  async exists(): Promise<boolean> {
    return this.prev !== null;
  }
  async load(): Promise<ChatCompletionMessageParam[] | null> {
    return this.prev;
  }
  async append(messages: ChatCompletionMessageParam[]): Promise<void> {
    this.appended.push(...messages);
  }
  async archive(): Promise<void> {
    this.archived++;
  }
  // ── v0.4.1 具名多会话：真实内存态实现，供 Kernel 门面测试用（不只是签名占位）──
  named = new Map<string, ChatCompletionMessageParam[]>();
  async list() {
    return [...this.named.keys()].map((id) => ({
      id,
      name: id,
      turnCount: this.named.get(id)!.length,
      lastActiveAt: new Date().toISOString(),
    }));
  }
  async loadById(id: string) {
    return this.named.get(id) ?? null;
  }
  async create(name?: string) {
    const id = name ?? `session-${this.named.size + 1}`;
    this.named.set(id, []);
    return { id };
  }
}

class StubLlm implements LlmClient {
  private i = 0;
  constructor(private readonly script: Array<{ text?: string; toolCalls?: ToolCall[] }>) {}
  async chat(): Promise<LlmResponse> {
    const step = this.script[this.i++];
    if (!step) {
      return { text: 'Done.', toolCalls: [], raw: { role: 'assistant', content: 'Done.' } };
    }
    return {
      text: step.text ?? null,
      toolCalls: step.toolCalls ?? [],
      raw: {
        role: 'assistant',
        content: step.text ?? '',
        ...(step.toolCalls && step.toolCalls.length
          ? {
              tool_calls: step.toolCalls.map((c) => ({
                id: c.id,
                type: 'function' as const,
                function: { name: c.name, arguments: c.rawArguments },
              })),
            }
          : {}),
      } as LlmResponse['raw'],
    };
  }
}

function silentUI(): AgentUI {
  return {
    onAssistantText: () => {},
    onAssistantTextDelta: () => {},
    onToolCall: () => {},
    onToolResult: () => {},
    onRetry: () => {},
    onNotice: () => {},
  };
}

function call(id: string, name: string, args: unknown): ToolCall {
  return { id, name, rawArguments: JSON.stringify(args) };
}

async function makeDeps(opts: {
  script: Array<{ text?: string; toolCalls?: ToolCall[] }>;
  ask?: (p: string) => Promise<string>;
  trace?: TraceSink;
  thresholds?: RiskThresholds;
  prevSession?: ChatCompletionMessageParam[];
}): Promise<{
  deps: KernelDeps;
  store: MockProductStore;
  readLog: () => Promise<OperationLogEntry[]>;
  cleanup: () => Promise<void>;
  sessionStore: MemorySessionStore;
}> {
  const store = new MockProductStore();
  await store.load();
  const dir = await mkdtemp(join(tmpdir(), 'kernel-'));
  const logPath = join(dir, 'ops.jsonl');
  const log = new OperationLog(logPath);
  const sessionStore = new MemorySessionStore(opts.prevSession);
  const deps: KernelDeps = {
    llm: new StubLlm(opts.script),
    registry: buildRegistry(0.3),
    stores: { product: store, order: new MockOrderStore() },
    log,
    ask: opts.ask ?? (async () => 'n'),
    ui: silentUI(),
    sessionStore,
    maxRounds: 10,
    budget: Number.POSITIVE_INFINITY,
    minKeepTurns: 2,
    charsPerToken: 4,
    policy: makeDefaultPolicy(false),
    thresholds: opts.thresholds ?? DEFAULT_THRESHOLDS,
    rejectStreak: new RejectStreak(2),
    trace: opts.trace,
  };
  const readLog = async (): Promise<OperationLogEntry[]> => {
    try {
      const raw = await readFile(logPath, 'utf-8');
      return raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
  return { deps, store, readLog, cleanup: () => rm(dir, { recursive: true, force: true }), sessionStore };
}

test('createKernel 装配出可用 Kernel；trace 不传 → 控制流正常（NoopTraceSink）', async () => {
  const { deps, store, cleanup } = await makeDeps({
    script: [{ toolCalls: [call('c1', 'update_price', { productId: 'SKU12345', newPrice: 49 })] }],
    ask: async () => 'y',
  });
  const kernel = createKernel(deps, 0);
  assert.ok(kernel instanceof Kernel);
  const r = await kernel.run(kernel.createSession(), 'change SKU12345 to 49');
  assert.equal(r.stopReason, 'completed');
  assert.equal((await store.get('SKU12345'))!.price, 49);
  await cleanup();
});

test('门面不改语义（验收 3）：经 Kernel.run 与直接 agent.runTurn 留痕完全一致', async () => {
  // 高危降价（59 → 10，跌幅 ~83% > 硬门 0.7）：硬门强制 double_confirm。
  const script = [{ toolCalls: [call('c1', 'update_price', { productId: 'SKU12345', newPrice: 10 })] }];

  // 经门面（double_confirm 需全词 yes 两道都过）
  const a = await makeDeps({ script: [...script], ask: async () => 'yes' });
  const kernel = createKernel(a.deps, 0);
  const rk = await kernel.run(kernel.createSession(), 'mark down SKU12345 to 10');
  const logK = await a.readLog();
  const priceK = (await a.store.get('SKU12345'))!.price;
  await a.cleanup();

  // 直接 Agent（同一脚本 / 同一 ask）
  const b = await makeDeps({ script: [...script], ask: async () => 'yes' });
  const agent = new Agent({
    llm: b.deps.llm,
    registry: b.deps.registry,
    stores: b.deps.stores,
    log: b.deps.log,
    ask: b.deps.ask,
    ui: b.deps.ui,
    maxRounds: b.deps.maxRounds,
    sessionStore: b.deps.sessionStore,
    budget: b.deps.budget,
    minKeepTurns: b.deps.minKeepTurns,
    charsPerToken: b.deps.charsPerToken,
    policy: b.deps.policy,
    thresholds: b.deps.thresholds,
    rejectStreak: b.deps.rejectStreak,
  });
  const ra = await agent.runTurn(agent.createSession(), 'mark down SKU12345 to 10');
  const logA = await b.readLog();
  const priceA = (await b.store.get('SKU12345'))!.price;
  await b.cleanup();

  assert.equal(rk.stopReason, ra.stopReason);
  assert.equal(priceK, priceA);
  assert.equal(logK.length, logA.length);
  assert.equal(logK[0].status, logA[0].status);
  assert.equal(logK[0].risk, logA[0].risk);
  assert.equal(logK[0].decision, logA[0].decision);
  // 高危经门面仍二次确认 → executed（两道 y 都过）。
  assert.equal(logK[0].status, 'executed');
  assert.equal(logK[0].decision, 'double_confirm');
});

test('写通路唯一（验收 4）：Kernel 公开方法集不含直写入口', () => {
  // 审视 Kernel 原型链上的公开方法名——应只有会话生命周期 + run + undo*。
  const names = Object.getOwnPropertyNames(Kernel.prototype).filter((n) => n !== 'constructor');
  const allowed = new Set([
    'createSession',
    'restoreSession',
    'hasPreviousSession',
    'loadPreviousSession',
    'archivePreviousSession',
    // v0.4.1：具名多会话门面（§4.5），纯转调 SessionStore 新方法，不引入直写入口。
    'listSessions',
    'loadSessionById',
    'createNamedSession',
    'run',
    'undoLast',
    'undoSession',
  ]);
  for (const n of names) {
    assert.ok(allowed.has(n), `unexpected public method on Kernel: ${n}`);
  }
  // 绝无 store / performWrite / applyRollback 等直写入口暴露。
  assert.ok(!names.includes('store'));
  assert.ok(!names.includes('performWrite'));
  assert.ok(!names.includes('applyRollback'));
});

test('v0.4.1 具名多会话门面：listSessions/createNamedSession/loadSessionById 纯转调 SessionStore（NF-2.2 / 不变量 5/6）', async () => {
  const { deps, sessionStore } = await makeDeps({ script: [{ text: 'ok' }] });
  const kernel = createKernel(deps, 0);

  // 初始无会话。
  assert.deepEqual(await kernel.listSessions(), []);

  // 新建具名会话 → 转调 sessionStore.create，返回 handle + 新 Session。
  const { handle, session } = await kernel.createNamedSession('my session');
  assert.ok(sessionStore.named.has(handle.id)); // 转调落到了真实的 sessionStore.create
  assert.ok(session); // Agent.createSession() 的结果，可续操作

  // listSessions 转调 sessionStore.list（不绕过 store，语义与直接调用一致）。
  const listed = await kernel.listSessions();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, handle.id);

  // loadSessionById：命中但历史为空（新建未 append 任何消息）→ sessionStore.loadById 返回 []，
  // 该桩不做 dropTrailingIncompleteTurn 式安全降级——只验证「转调到位」，不验证空历史语义
  // （空历史语义已由 JsonlSessionStore 专门测试覆盖，checkpoint 3）。
  const restored = await kernel.loadSessionById(handle.id);
  assert.ok(restored); // agent.restoreSession([]) 仍返回一个可续操作 Session（非 null）

  // loadSessionById：未命中 → null（安全降级，不抛错）。
  assert.equal(await kernel.loadSessionById('nonexistent-id'), null);
});

test('换前端零侵入（验收 5）：测试驱动器仅持有 Kernel 即可完成 run + undo 全交互', async () => {
  const { deps, store, cleanup } = await makeDeps({
    script: [
      { toolCalls: [call('c1', 'update_price', { productId: 'SKU67890', newPrice: 120 })] },
      { text: 'done' },
    ],
    ask: async () => 'y',
    thresholds: { priceDropHighPct: 9, priceDropGatePct: 9, stockChangeHighPct: 9 },
  });
  const kernel = createKernel(deps, 0);
  // 驱动器只用 Kernel 公开方法——不 import Agent / RollbackService 实现、不持 store。
  const session = kernel.createSession();
  await kernel.run(session, 'change SKU67890 to 120');
  assert.equal((await store.get('SKU67890'))!.price, 120);
  // undo 同样经门面。
  const undo = await kernel.undoLast();
  assert.equal(undo.rolledback + undo.cancelled, 1);
  await cleanup();
});

test('门面续接会话（验收 1）：hasPreviousSession / loadPreviousSession / archive', async () => {
  const prev: ChatCompletionMessageParam[] = [
    { role: 'system', content: 'old' },
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
  ];
  const { deps, cleanup, sessionStore } = await makeDeps({ script: [], prevSession: prev });
  const kernel = createKernel(deps, 0);
  assert.equal(await kernel.hasPreviousSession(), true);
  const restored = await kernel.loadPreviousSession();
  assert.ok(restored);
  assert.equal(restored!.turnCount(), 1);
  await kernel.archivePreviousSession();
  assert.equal(sessionStore.archived, 1);
  await cleanup();
});

test('硬门在统一配置下打不穿（验收 9）：最激进策略 + 阈值放宽，库存清零仍强制人工', async () => {
  // 即便注入「对一切都 auto_approve」的最激进策略 + 阈值拉高，库存清零（红线）仍被
  // gateDecision 后置兜底改写为 double_confirm（硬门是内核常量，配置/策略都打不穿）。
  const { deps, store, readLog, cleanup } = await makeDeps({
    script: [{ toolCalls: [call('c1', 'update_stock', { productId: 'SKU12345', mode: 'absolute', value: 0 })] }],
    ask: async () => 'n', // 用户拒绝
    thresholds: { priceDropHighPct: 9, priceDropGatePct: 9, stockChangeHighPct: 9 },
  });
  // 覆盖 deps.policy：对一切都 auto_approve（比 lenient 更激进）。
  deps.policy = { decide: () => 'auto_approve' };
  const kernel = createKernel(deps, 0);
  await kernel.run(kernel.createSession(), 'set SKU12345 stock to 0');
  // 未确认 → store 零变更。
  assert.equal((await store.get('SKU12345'))!.stock, 120);
  const logs = await readLog();
  assert.equal(logs[0].status, 'cancelled');
  assert.equal(logs[0].decision, 'double_confirm'); // 硬门后置兜底，策略打不穿
  await cleanup();
});
