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
import type { SessionStore } from '../session/sessionStore.js';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';

/** 内存会话存储桩：集成测里不落真盘，仅收集 append 的消息。 */
class MemorySessionStore implements SessionStore {
  appended: ChatCompletionMessageParam[] = [];
  async exists(): Promise<boolean> {
    return false;
  }
  async load(): Promise<ChatCompletionMessageParam[] | null> {
    return null;
  }
  async append(messages: ChatCompletionMessageParam[]): Promise<void> {
    this.appended.push(...messages);
  }
  async archive(): Promise<void> {}
}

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
    sessionStore: new MemorySessionStore(),
    budget: Number.POSITIVE_INFINITY, // 既有用例不测裁剪：预算无限 → 永不裁剪
    minKeepTurns: 2,
    charsPerToken: 4,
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

/** 按序列返回答案的 ask 桩；超出序列后返回最后一个（或 'n' 兜底）。 */
function scriptedAsk(answers: string[]): (p: string) => Promise<string> {
  let i = 0;
  return async () => answers[i++] ?? answers[answers.length - 1] ?? 'n';
}

test('查询商品：read 工具直接执行，无确认，不记日志', async () => {
  const { agent, ui, readLog, cleanup } = await setup({
    script: [
      { toolCalls: [call('c1', 'query_product', { productId: 'SKU12345' })] },
      { text: '该商品价格 ¥59，库存 120 件。' },
    ],
  });
  const r = await agent.runTurn(agent.createSession(), '查一下 SKU12345');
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
  const r = await agent.runTurn(agent.createSession(), '把 SKU12345 改成 49 块');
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
  await agent.runTurn(agent.createSession(), 'SKU67890 库存加 50');
  assert.equal((await store.get('SKU67890'))!.stock, 95);
  assert.equal((await readLog())[0].status, 'executed');
  await cleanup();
});

test('取消：store 零变更，日志 cancelled', async () => {
  const { agent, store, readLog, cleanup } = await setup({
    script: [{ toolCalls: [call('c1', 'update_price', { productId: 'SKU12345', newPrice: 49 })] }],
    ask: async () => 'n',
  });
  await agent.runTurn(agent.createSession(), '把 SKU12345 改成 49 块');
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
  await agent.runTurn(agent.createSession(), '把 NOPE 改成 49');
  const logs = await readLog();
  assert.equal(logs[0].status, 'failed');
  await cleanup();
});

test('参数非法：校验失败不执行，不记日志', async () => {
  const { agent, store, readLog, ui, cleanup } = await setup({
    script: [{ toolCalls: [call('c1', 'update_price', { productId: 'SKU12345', newPrice: -5 })] }],
    ask: async () => 'y',
  });
  await agent.runTurn(agent.createSession(), '把 SKU12345 改成 -5');
  assert.equal((await store.get('SKU12345'))!.price, 59);
  assert.equal((await readLog()).length, 0); // 校验在确认/日志之前就拦下
  assert.ok(ui.events.some((e) => e.includes('argument validation failed')));
  await cleanup();
});

test('调用不存在的工具：回写错误，不崩', async () => {
  const { agent, ui, cleanup } = await setup({
    script: [{ toolCalls: [call('c1', 'delete_everything', {})] }],
  });
  const r = await agent.runTurn(agent.createSession(), '删库');
  assert.equal(r.stopReason, 'completed');
  assert.ok(ui.events.some((e) => e.includes('Unknown tool')));
  await cleanup();
});

test('参数非合法 JSON：回写错误，不崩', async () => {
  const { agent, ui, cleanup } = await setup({
    script: [{ toolCalls: [{ id: 'c1', name: 'query_product', rawArguments: '{bad json' }] }],
  });
  const r = await agent.runTurn(agent.createSession(), '查询');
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
    sessionStore: new MemorySessionStore(),
    budget: Number.POSITIVE_INFINITY,
    minKeepTurns: 2,
    charsPerToken: 4,
  });
  const r = await agent.runTurn(agent.createSession(), '随便');
  assert.equal(r.stopReason, 'error');
  assert.ok(ui.events.some((e) => e.includes('LLM request failed')));
});

test('循环有界：反复调用工具达到 maxRounds 安全终止', async () => {
  // 每轮都返回一个 read 工具调用，永不停止 → 应被 maxRounds 兜底。
  const script = Array.from({ length: 20 }, () => ({
    toolCalls: [call('c', 'query_product', { productId: 'SKU12345' })],
  }));
  const { agent, ui, cleanup } = await setup({ script, maxRounds: 3 });
  const r = await agent.runTurn(agent.createSession(), '一直查');
  assert.equal(r.stopReason, 'max_rounds');
  assert.ok(ui.events.some((e) => e.includes('maximum number of loop rounds')));
  await cleanup();
});

test('多轮：连续两个写操作走批量确认，approve all 各落地一次', async () => {
  // v0.0.3：一轮两个写不再逐个 y/n，而是一次批量汇总 + 三态选择（approve all）。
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
    ask: async () => { asks++; return 'a'; },
  });
  await agent.runTurn(agent.createSession(), '把两个都降价');
  assert.equal(asks, 1); // 批量只问一次（approve all）
  assert.equal((await store.get('SKU12345'))!.price, 49);
  assert.equal((await store.get('SKU67890'))!.price, 99);
  const logs = await readLog();
  assert.equal(logs.length, 2);
  assert.ok(logs.every((l) => l.status === 'executed'));
  await cleanup();
});

// ── v0.0.3 一轮内分派：读并行 / 写串行批量确认（验收 1–7）──

test('验收1 一轮多查询：结果各对应正确商品、id 不串号、无日志', async () => {
  const { agent, ui, readLog, cleanup } = await setup({
    script: [
      {
        toolCalls: [
          call('rA', 'query_product', { productId: 'SKU12345' }),
          call('rB', 'query_product', { productId: 'SKU67890' }),
          call('rC', 'query_product', { productId: 'SKU24680' }),
        ],
      },
      { text: 'Here are the three products.' },
    ],
  });
  const history = agent.createSession();
  const r = await agent.runTurn(history, '看看三个商品');
  assert.equal(r.stopReason, 'completed');
  // 每个 id 都有且仅有一条 tool 结果，内容对应正确商品（不串号 NF-2.1）。
  const msgs = history.all() as any[];
  const byId = new Map(
    msgs.filter((m) => m.role === 'tool').map((m) => [m.tool_call_id, m.content]),
  );
  assert.match(byId.get('rA'), /SKU12345/);
  assert.match(byId.get('rB'), /SKU67890/);
  assert.match(byId.get('rC'), /SKU24680/);
  assert.equal((await readLog()).length, 0); // read 不记日志
  assert.equal(ui.events.filter((e) => e.startsWith('result:query_product:')).length, 3);
  await cleanup();
});

test('验收1/5(读侧) 一轮多查询含不存在商品：其余正确、失败项明确回写、不崩', async () => {
  const { agent, cleanup } = await setup({
    script: [
      {
        toolCalls: [
          call('rA', 'query_product', { productId: 'SKU12345' }),
          call('rX', 'query_product', { productId: 'NOPE' }),
          call('rC', 'query_product', { productId: 'SKU24680' }),
        ],
      },
      { text: 'done' },
    ],
  });
  const history = agent.createSession();
  const r = await agent.runTurn(history, '查三个其中一个不存在');
  assert.equal(r.stopReason, 'completed');
  const byId = new Map(
    (history.all() as any[])
      .filter((m) => m.role === 'tool')
      .map((m) => [m.tool_call_id, m.content]),
  );
  assert.match(byId.get('rA'), /SKU12345/);
  assert.match(byId.get('rC'), /SKU24680/);
  assert.match(byId.get('rX'), /Error|not found|Failed/i); // 失败项有明确错误回写
  await cleanup();
});

test('验收2/7 批量改价 approve all：汇总含旧→新、各落地、各一条 executed 日志', async () => {
  const askLog: string[] = [];
  const { agent, store, readLog, cleanup } = await setup({
    script: [
      {
        toolCalls: [
          call('w1', 'update_price', { productId: 'SKU12345', newPrice: 39 }),
          call('w2', 'update_price', { productId: 'SKU67890', newPrice: 39 }),
          call('w3', 'update_price', { productId: 'SKU24680', newPrice: 39 }),
        ],
      },
    ],
    ask: async (p) => { askLog.push(p); return 'a'; },
  });
  await agent.runTurn(agent.createSession(), '三个都降到 39');
  // 汇总披露：批量 prompt 含每项旧值→新值（NF-1.1）。
  assert.equal(askLog.length, 1); // 一次批量汇总
  assert.match(askLog[0], /59.*→.*39/);
  assert.match(askLog[0], /129.*→.*39/);
  assert.match(askLog[0], /299.*→.*39/);
  // 各落地一次
  assert.equal((await store.get('SKU12345'))!.price, 39);
  assert.equal((await store.get('SKU67890'))!.price, 39);
  assert.equal((await store.get('SKU24680'))!.price, 39);
  const logs = await readLog();
  assert.equal(logs.length, 3);
  assert.ok(logs.every((l) => l.status === 'executed'));
  await cleanup();
});

test('验收3 批量改价 review each：某项取消、其余确认、取消项零变更', async () => {
  const { agent, store, readLog, cleanup } = await setup({
    script: [
      {
        toolCalls: [
          call('w1', 'update_price', { productId: 'SKU12345', newPrice: 39 }),
          call('w2', 'update_price', { productId: 'SKU67890', newPrice: 39 }),
          call('w3', 'update_price', { productId: 'SKU24680', newPrice: 39 }),
        ],
      },
    ],
    // 先选 review each，再逐项 y / n / y。
    ask: scriptedAsk(['r', 'y', 'n', 'y']),
  });
  await agent.runTurn(agent.createSession(), '逐个看着改');
  assert.equal((await store.get('SKU12345'))!.price, 39); // 确认
  assert.equal((await store.get('SKU67890'))!.price, 129); // 取消 → 原价不变
  assert.equal((await store.get('SKU24680'))!.price, 39); // 确认
  const logs = await readLog();
  const byArgs = new Map(logs.map((l) => [(l.toolCall.args as any).productId, l.status]));
  assert.equal(byArgs.get('SKU12345'), 'executed');
  assert.equal(byArgs.get('SKU67890'), 'cancelled');
  assert.equal(byArgs.get('SKU24680'), 'executed');
  await cleanup();
});

test('验收4 整批 cancel：所有商品不变、无 executed 日志', async () => {
  const { agent, store, readLog, cleanup } = await setup({
    script: [
      {
        toolCalls: [
          call('w1', 'update_price', { productId: 'SKU12345', newPrice: 39 }),
          call('w2', 'update_price', { productId: 'SKU67890', newPrice: 39 }),
        ],
      },
    ],
    ask: async () => 'c',
  });
  await agent.runTurn(agent.createSession(), '算了别改');
  assert.equal((await store.get('SKU12345'))!.price, 59);
  assert.equal((await store.get('SKU67890'))!.price, 129);
  const logs = await readLog();
  assert.equal(logs.length, 2);
  assert.ok(logs.every((l) => l.status === 'cancelled')); // 仅 cancelled，无 executed
  await cleanup();
});

test('验收5 部分失败不污染：某项商品不存在，其余落地、各留痕、失败项数据不变、不崩', async () => {
  const { agent, store, readLog, cleanup } = await setup({
    script: [
      {
        toolCalls: [
          call('w1', 'update_price', { productId: 'SKU12345', newPrice: 39 }),
          call('wX', 'update_price', { productId: 'NOPE', newPrice: 39 }),
          call('w3', 'update_price', { productId: 'SKU24680', newPrice: 39 }),
        ],
      },
    ],
    ask: async () => 'a',
  });
  const history = agent.createSession();
  const r = await agent.runTurn(history, '三个其中一个不存在');
  assert.equal(r.stopReason, 'completed'); // 不崩
  assert.equal((await store.get('SKU12345'))!.price, 39); // 落地
  assert.equal((await store.get('SKU24680'))!.price, 39); // 落地
  const logs = await readLog();
  const byArgs = new Map(logs.map((l) => [(l.toolCall.args as any).productId, l.status]));
  assert.equal(byArgs.get('SKU12345'), 'executed');
  assert.equal(byArgs.get('SKU24680'), 'executed');
  assert.equal(byArgs.get('NOPE'), 'failed'); // 失败项独立留痕
  // 失败项回写明确错误，且每个 id 都有结果（NF-2.1）。
  const byId = new Map(
    (history.all() as any[])
      .filter((m) => m.role === 'tool')
      .map((m) => [m.tool_call_id, m.content]),
  );
  assert.match(byId.get('wX'), /Error|not found/i);
  assert.ok(byId.has('w1') && byId.has('w3'));
  await cleanup();
});

test('验收6 读写混合分区：读并行、写串行确认、无并行写、写数=确认=落地', async () => {
  // 探针：记录每个写 handler 的进入/退出时刻，断言写区间不重叠（串行）。
  const writeIntervals: Array<[number, number]> = [];
  const origSetPrice = MockProductStore.prototype.setPrice;
  let writeActive = 0;
  let overlapDetected = false;
  MockProductStore.prototype.setPrice = async function (id: string, price: number) {
    writeActive++;
    if (writeActive > 1) overlapDetected = true;
    const start = Date.now();
    await new Promise((res) => setTimeout(res, 5)); // 拉长窗口以暴露并行
    const out = await origSetPrice.call(this, id, price);
    writeIntervals.push([start, Date.now()]);
    writeActive--;
    return out;
  };
  try {
    const { agent, store, readLog, cleanup } = await setup({
      script: [
        {
          // 读写交错返回，分区应不依赖顺序。
          toolCalls: [
            call('r1', 'query_product', { productId: 'SKU12345' }),
            call('w1', 'update_price', { productId: 'SKU12345', newPrice: 39 }),
            call('r2', 'query_product', { productId: 'SKU67890' }),
            call('w2', 'update_price', { productId: 'SKU67890', newPrice: 39 }),
          ],
        },
      ],
      ask: async () => 'a',
    });
    await agent.runTurn(agent.createSession(), '查两个并都改价');
    assert.equal(overlapDetected, false); // 无并行写（NF-1.2 / NF-5.2）
    assert.equal((await store.get('SKU12345'))!.price, 39);
    assert.equal((await store.get('SKU67890'))!.price, 39);
    const logs = await readLog();
    assert.equal(logs.length, 2); // 写数=落地数
    assert.ok(logs.every((l) => l.status === 'executed'));
    await cleanup();
  } finally {
    MockProductStore.prototype.setPrice = origSetPrice;
  }
});

test('验收7 门控不被批量破坏：cancel 时写 handler 零调用（无未确认就落地）', async () => {
  const origSetPrice = MockProductStore.prototype.setPrice;
  let writeCalls = 0;
  MockProductStore.prototype.setPrice = async function (id: string, price: number) {
    writeCalls++;
    return origSetPrice.call(this, id, price);
  };
  try {
    const { agent, cleanup } = await setup({
      script: [
        {
          toolCalls: [
            call('w1', 'update_price', { productId: 'SKU12345', newPrice: 39 }),
            call('w2', 'update_price', { productId: 'SKU67890', newPrice: 39 }),
          ],
        },
      ],
      ask: async () => 'c', // 整批取消
    });
    await agent.runTurn(agent.createSession(), '都别改');
    assert.equal(writeCalls, 0); // 未确认 → store 写零次（不变量 1）
    await cleanup();
  } finally {
    MockProductStore.prototype.setPrice = origSetPrice;
  }
});
