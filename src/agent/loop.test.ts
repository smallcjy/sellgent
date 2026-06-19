import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent, type AgentUI } from './loop.js';
import type { LlmClient, LlmResponse } from '../llm/client.js';
import type { ToolCall } from './types.js';
import { MockProductStore } from '../mock/mockProductStore.js';
import { buildRegistry } from '../tools/index.js';
import { OperationLog, type OperationLogEntry } from '../logging/operationLog.js';

/** 打桩 LLM：按预设脚本逐轮返回，不消耗真实 token。 */
class StubLlm implements LlmClient {
  private i = 0;
  constructor(private readonly script: Array<{ text?: string; toolCalls?: ToolCall[] }>) {}
  async chat(): Promise<LlmResponse> {
    const step = this.script[this.i++];
    if (!step) {
      // 脚本耗尽：默认无工具调用，正常终止。
      return { text: '（无更多动作）', toolCalls: [], raw: { role: 'assistant', content: '' } };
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

function collectUI(): AgentUI & { events: string[] } {
  const events: string[] = [];
  return {
    events,
    onAssistantText: (t) => events.push(`text:${t}`),
    onAssistantTextDelta: (d) => events.push(`delta:${d}`),
    onToolCall: (n, a) => events.push(`call:${n}:${JSON.stringify(a)}`),
    onToolResult: (n, s) => events.push(`result:${n}:${s}`),
    onRetry: (i) => events.push(`retry:${i.attempt}/${i.max}`),
    onNotice: (t) => events.push(`notice:${t}`),
  };
}

async function setup(opts: {
  script: Array<{ text?: string; toolCalls?: ToolCall[] }>;
  ask?: (p: string) => Promise<string>;
  maxRounds?: number;
}) {
  const store = new MockProductStore();
  await store.load();
  const dir = await mkdtemp(join(tmpdir(), 'agentlog-'));
  const logPath = join(dir, 'ops.jsonl');
  const log = new OperationLog(logPath);
  const ui = collectUI();
  const agent = new Agent({
    llm: new StubLlm(opts.script),
    registry: buildRegistry(),
    store,
    log,
    ask: opts.ask ?? (async () => 'n'),
    ui,
    maxRounds: opts.maxRounds ?? 10,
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

function call(id: string, name: string, args: unknown): ToolCall {
  return { id, name, rawArguments: JSON.stringify(args) };
}

test('查询商品：read 工具直接执行，无确认，不记日志', async () => {
  const { agent, ui, readLog, cleanup } = await setup({
    script: [
      { toolCalls: [call('c1', 'query_product', { productId: 'SKU12345' })] },
      { text: '该商品价格 ¥59，库存 120 件。' },
    ],
  });
  const r = await agent.runTurn(agent.createHistory(), '查一下 SKU12345');
  assert.equal(r.stopReason, 'completed');
  assert.ok(ui.events.some((e) => e.startsWith('result:query_product:')));
  assert.equal((await readLog()).length, 0); // read 不记日志
  await cleanup();
});

test('改价：确认后执行，store 更新，日志 executed', async () => {
  const { agent, store, readLog, cleanup } = await setup({
    script: [{ toolCalls: [call('c1', 'update_price', { productId: 'SKU12345', newPrice: 49 })] }],
    ask: async () => 'y',
  });
  const r = await agent.runTurn(agent.createHistory(), '把 SKU12345 改成 49 块');
  assert.equal(r.stopReason, 'completed');
  assert.equal((await store.get('SKU12345'))!.price, 49);
  const logs = await readLog();
  assert.equal(logs.length, 1);
  assert.equal(logs[0].status, 'executed');
  assert.deepEqual(logs[0].before, { price: 59, stock: 120 });
  assert.deepEqual(logs[0].after, { price: 49, stock: 120 });
  await cleanup();
});

test('改库存 delta：确认后执行', async () => {
  const { agent, store, readLog, cleanup } = await setup({
    script: [{ toolCalls: [call('c1', 'update_stock', { productId: 'SKU67890', mode: 'delta', value: 50 })] }],
    ask: async () => 'y',
  });
  await agent.runTurn(agent.createHistory(), 'SKU67890 库存加 50');
  assert.equal((await store.get('SKU67890'))!.stock, 95);
  assert.equal((await readLog())[0].status, 'executed');
  await cleanup();
});

test('取消：store 零变更，日志 cancelled', async () => {
  const { agent, store, readLog, cleanup } = await setup({
    script: [{ toolCalls: [call('c1', 'update_price', { productId: 'SKU12345', newPrice: 49 })] }],
    ask: async () => 'n',
  });
  await agent.runTurn(agent.createHistory(), '把 SKU12345 改成 49 块');
  assert.equal((await store.get('SKU12345'))!.price, 59); // 不变
  const logs = await readLog();
  assert.equal(logs[0].status, 'cancelled');
  assert.deepEqual(logs[0].before, logs[0].after);
  await cleanup();
});

test('商品不存在：写操作不执行，日志 failed', async () => {
  const { agent, readLog, cleanup } = await setup({
    script: [{ toolCalls: [call('c1', 'update_price', { productId: 'NOPE', newPrice: 49 })] }],
    ask: async () => 'y', // 即便确认也不应执行（商品不存在，确认前就拦截）
  });
  await agent.runTurn(agent.createHistory(), '把 NOPE 改成 49');
  const logs = await readLog();
  assert.equal(logs[0].status, 'failed');
  await cleanup();
});

test('参数非法：校验失败不执行，不记日志', async () => {
  const { agent, store, readLog, ui, cleanup } = await setup({
    script: [{ toolCalls: [call('c1', 'update_price', { productId: 'SKU12345', newPrice: -5 })] }],
    ask: async () => 'y',
  });
  await agent.runTurn(agent.createHistory(), '把 SKU12345 改成 -5');
  assert.equal((await store.get('SKU12345'))!.price, 59);
  assert.equal((await readLog()).length, 0); // 校验在确认/日志之前就拦下
  assert.ok(ui.events.some((e) => e.includes('argument validation failed')));
  await cleanup();
});

test('调用不存在的工具：回写错误，不崩', async () => {
  const { agent, ui, cleanup } = await setup({
    script: [{ toolCalls: [call('c1', 'delete_everything', {})] }],
  });
  const r = await agent.runTurn(agent.createHistory(), '删库');
  assert.equal(r.stopReason, 'completed');
  assert.ok(ui.events.some((e) => e.includes('Unknown tool')));
  await cleanup();
});

test('参数非合法 JSON：回写错误，不崩', async () => {
  const { agent, ui, cleanup } = await setup({
    script: [{ toolCalls: [{ id: 'c1', name: 'query_product', rawArguments: '{bad json' }] }],
  });
  const r = await agent.runTurn(agent.createHistory(), '查询');
  assert.equal(r.stopReason, 'completed');
  assert.ok(ui.events.some((e) => e.includes('not valid JSON')));
  await cleanup();
});

test('LLM 抛错：安全终止，stopReason=error', async () => {
  const store = new MockProductStore();
  await store.load();
  const failing: LlmClient = { async chat() { throw new Error('429 限流'); } };
  const ui = collectUI();
  const agent = new Agent({
    llm: failing,
    registry: buildRegistry(),
    store,
    log: new OperationLog(join(await mkdtemp(join(tmpdir(), 'l-')), 'o.jsonl')),
    ask: async () => 'y',
    ui,
    maxRounds: 10,
  });
  const r = await agent.runTurn(agent.createHistory(), '随便');
  assert.equal(r.stopReason, 'error');
  assert.ok(ui.events.some((e) => e.includes('LLM request failed')));
});

test('循环有界：反复调用工具达到 maxRounds 安全终止', async () => {
  // 每轮都返回一个 read 工具调用，永不停止 → 应被 maxRounds 兜底。
  const script = Array.from({ length: 20 }, () => ({
    toolCalls: [call('c', 'query_product', { productId: 'SKU12345' })],
  }));
  const { agent, ui, cleanup } = await setup({ script, maxRounds: 3 });
  const r = await agent.runTurn(agent.createHistory(), '一直查');
  assert.equal(r.stopReason, 'max_rounds');
  assert.ok(ui.events.some((e) => e.includes('maximum number of loop rounds')));
  await cleanup();
});

test('多轮：连续两个写操作逐个拦截确认', async () => {
  let asks = 0;
  const { agent, store, readLog, cleanup } = await setup({
    script: [
      {
        toolCalls: [
          call('c1', 'update_price', { productId: 'SKU12345', newPrice: 49 }),
          call('c2', 'update_price', { productId: 'SKU67890', newPrice: 99 }),
        ],
      },
    ],
    ask: async () => { asks++; return 'y'; },
  });
  await agent.runTurn(agent.createHistory(), '把两个都降价');
  assert.equal(asks, 2); // 逐个确认
  assert.equal((await store.get('SKU12345'))!.price, 49);
  assert.equal((await store.get('SKU67890'))!.price, 99);
  assert.equal((await readLog()).length, 2);
  await cleanup();
});
