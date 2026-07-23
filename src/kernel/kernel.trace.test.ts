import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { createKernel, type KernelDeps } from './kernel.js';
import type { AgentUI } from '../agent/loop.js';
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
import { MemoryTraceSink, NoopTraceSink } from '../trace/sinks.js';
import type { TraceEvent, TraceSink } from '../trace/types.js';

const DEFAULT_THRESHOLDS: RiskThresholds = {
  priceDropHighPct: 0.5,
  priceDropGatePct: 0.7,
  stockChangeHighPct: 0.5,
};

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
  async append(): Promise<void> {}
  async archive(): Promise<void> {}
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

/** 每次 emit 都抛错的 sink（验 fail-safe）。 */
class ThrowingTraceSink implements TraceSink {
  calls = 0;
  emit(): void {
    this.calls++;
    throw new Error('trace sink boom');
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
}): Promise<{
  deps: KernelDeps;
  store: MockProductStore;
  log: OperationLog;
  readLog: () => Promise<OperationLogEntry[]>;
  cleanup: () => Promise<void>;
}> {
  const store = new MockProductStore();
  await store.load();
  const dir = await mkdtemp(join(tmpdir(), 'kerneltrace-'));
  const logPath = join(dir, 'ops.jsonl');
  const log = new OperationLog(logPath);
  const deps: KernelDeps = {
    llm: new StubLlm(opts.script),
    registry: buildRegistry(0.3, []),
    stores: { product: store, order: new MockOrderStore() },
    log,
    ask: opts.ask ?? (async () => 'n'),
    ui: silentUI(),
    sessionStore: new MemorySessionStore(),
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
  return { deps, store, log, readLog, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('trace 事件序列（验收 6）：多轮+写经门面，MemoryTraceSink 收到结构化序列', async () => {
  const sink = new MemoryTraceSink();
  const { deps, cleanup } = await makeDeps({
    script: [
      { toolCalls: [call('c1', 'update_price', { productId: 'SKU67890', newPrice: 120 })] },
      { text: 'updated' },
    ],
    ask: async () => 'y',
    trace: sink,
    thresholds: { priceDropHighPct: 9, priceDropGatePct: 9, stockChangeHighPct: 9 },
  });
  const kernel = createKernel(deps, 0);
  await kernel.run(kernel.createSession(), 'change SKU67890 to 120');

  const types = sink.events.map((e) => e.type);
  assert.deepEqual(types, [
    'turn_start',
    'llm_call', // round 1
    'tool_dispatch',
    'gate_decision',
    'llm_call', // round 2 (text only)
    'turn_stop',
  ]);
  // seq 单调递增。
  assert.deepEqual(sink.events.map((e) => e.seq), [0, 1, 2, 3, 4, 5]);
  const gate = sink.events.find((e): e is Extract<TraceEvent, { type: 'gate_decision' }> => e.type === 'gate_decision')!;
  assert.equal(gate.toolName, 'update_price');
  assert.equal(gate.executed, true);
  const stop = sink.events.find((e): e is Extract<TraceEvent, { type: 'turn_stop' }> => e.type === 'turn_stop')!;
  assert.equal(stop.stopReason, 'completed');
  await cleanup();
});

test('抛错 sink fail-safe（验收 7 / 12）：硬门写仍被拦截、store 零变更、不崩', async () => {
  const sink = new ThrowingTraceSink();
  const { deps, store, readLog, cleanup } = await makeDeps({
    // 库存清零（硬门）。
    script: [{ toolCalls: [call('c1', 'update_stock', { productId: 'SKU12345', mode: 'absolute', value: 0 })] }],
    ask: async () => 'n', // 用户拒绝
    trace: sink,
  });
  const kernel = createKernel(deps, 0);
  // 即便每次 emit 都抛错，run 必须正常完成、不冒泡。
  const r = await kernel.run(kernel.createSession(), 'set SKU12345 stock to 0');
  assert.equal(r.stopReason, 'completed');
  // emit 确实被调用过（证明走了旁路）。
  assert.ok(sink.calls > 0);
  // 写被正常拦截：store 零变更。
  assert.equal((await store.get('SKU12345'))!.stock, 120);
  const logs = await readLog();
  assert.equal(logs[0].status, 'cancelled');
  assert.equal(logs[0].decision, 'double_confirm'); // 硬门未被 trace 失败放过
  await cleanup();
});

test('开关不改控制流（验收 8）：memory（开）vs noop（关）拦截/结果完全一致', async () => {
  const script = [{ toolCalls: [call('c1', 'update_stock', { productId: 'SKU12345', mode: 'absolute', value: 0 })] }];

  const withMem = await makeDeps({ script: [...script], ask: async () => 'n', trace: new MemoryTraceSink() });
  const km = createKernel(withMem.deps, 0);
  const rm1 = await km.run(km.createSession(), 'set SKU12345 stock to 0');
  const stockM = (await withMem.store.get('SKU12345'))!.stock;
  const logM = await withMem.readLog();
  await withMem.cleanup();

  const withNoop = await makeDeps({ script: [...script], ask: async () => 'n', trace: new NoopTraceSink() });
  const kn = createKernel(withNoop.deps, 0);
  const rn = await kn.run(kn.createSession(), 'set SKU12345 stock to 0');
  const stockN = (await withNoop.store.get('SKU12345'))!.stock;
  const logN = await withNoop.readLog();
  await withNoop.cleanup();

  assert.equal(rm1.stopReason, rn.stopReason);
  assert.equal(stockM, stockN);
  assert.equal(stockM, 120); // 都被拦截
  assert.equal(logM[0].status, logN[0].status);
  assert.equal(logM[0].decision, logN[0].decision);
});

test('回滚旁路（验收 6 / 11）：Kernel.undoSession 收到 rollback_summary，回滚分级不变', async () => {
  const sink = new MemoryTraceSink();
  const { deps, store, cleanup } = await makeDeps({
    script: [
      { toolCalls: [call('c1', 'update_price', { productId: 'SKU67890', newPrice: 120 })] },
      { text: 'ok' },
    ],
    ask: async () => 'y',
    trace: sink,
    thresholds: { priceDropHighPct: 9, priceDropGatePct: 9, stockChangeHighPct: 9 },
  });
  const kernel = createKernel(deps, 0);
  await kernel.run(kernel.createSession(), 'change SKU67890 to 120');
  assert.equal((await store.get('SKU67890'))!.price, 120);

  // 回滚（确认通过）。
  const undo = await kernel.undoSession();
  assert.equal(undo.rolledback, 1);
  // 价格还原。
  assert.equal((await store.get('SKU67890'))!.price, 129);

  const summary = sink.events.find(
    (e): e is Extract<TraceEvent, { type: 'rollback_summary' }> => e.type === 'rollback_summary',
  );
  assert.ok(summary);
  assert.equal(summary!.rolledback, 1);
  assert.equal(summary!.cancelled, 0);
  await cleanup();
});
