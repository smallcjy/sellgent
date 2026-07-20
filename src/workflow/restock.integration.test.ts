/**
 * v0.3.3 「大促备货」SOP 端到端集成测（实现计划 §6 任务 6 / §7 验收 V-06/V-09/V-12/V-13/V-14）。
 *
 * 本文件只新增测试，不改任何生产代码（gate.ts / loop.ts / policy.ts / 已有工具一律不动）。
 * 核心不变量：模板驱动的批量写，仍然逐个单独过确认门——不存在「整体确认一次自动跑完」的旁路。
 * 写法沿用 src/agent/gate.integration.test.ts 与 src/workflow/priceResponse.integration.test.ts 的
 * 标准集成测试范式：StubLlm 脚本吐 tool_calls、Mock store 注入、脚本化 ask 函数、经真实 Agent 跑
 * （不直接单测 gateDecision / dispatchTurn）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent, type AgentUI } from '../agent/loop.js';
import type { LlmClient, LlmResponse } from '../llm/client.js';
import type { ToolCall } from '../agent/types.js';
import { MockProductStore } from '../mock/mockProductStore.js';
import { MockOrderStore } from '../mock/mockOrderStore.js';
import type { ProductStore } from '../domain/productStore.js';
import { buildRegistry } from '../tools/index.js';
import { OperationLog, type OperationLogEntry } from '../logging/operationLog.js';
import type { SessionStore } from '../session/sessionStore.js';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { makeDefaultPolicy, type Policy } from '../agent/policy.js';
import { RejectStreak } from '../agent/rejectStreak.js';
import type { RiskThresholds } from '../agent/gate.js';

/** spec 默认阈值（降价高危 50% / 硬门 70% / 库存波动 50%），与既有集成测保持一致。 */
const TH: RiskThresholds = {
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
  async create() { return { id: 'stub' };
  }
  async append(): Promise<void> {}
  async archive(): Promise<void> {}
}

class StubLlm implements LlmClient {
  private i = 0;
  constructor(private readonly script: Array<{ text?: string; toolCalls?: ToolCall[] }>) {}
  async chat(): Promise<LlmResponse> {
    const step = this.script[this.i++];
    if (!step) return { text: 'done', toolCalls: [], raw: { role: 'assistant', content: 'done' } };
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

function call(id: string, name: string, args: unknown): ToolCall {
  return { id, name, rawArguments: JSON.stringify(args) };
}

interface SeedProduct {
  id: string;
  title: string;
  price: number;
  stock: number;
}

async function makeSeedStore(dir: string, products: SeedProduct[]): Promise<MockProductStore> {
  const seedPath = join(dir, 'seed.json');
  await writeFile(seedPath, JSON.stringify(products), 'utf-8');
  const store = new MockProductStore(seedPath);
  await store.load();
  return store;
}

async function setup(opts: {
  script: Array<{ text?: string; toolCalls?: ToolCall[] }>;
  ask?: (p: string) => Promise<string>;
  policy?: Policy;
  /** 默认用 products 建种子 Mock store；传 store 则直接用（用于失败注入场景）。 */
  products?: SeedProduct[];
  store?: ProductStore;
  maxRounds?: number;
}) {
  const dir = await mkdtemp(join(tmpdir(), 'restockint-'));
  const store = opts.store ?? (await makeSeedStore(dir, opts.products ?? []));
  const logPath = join(dir, 'ops.jsonl');
  const log = new OperationLog(logPath);
  const ui = collectUI();
  const agent = new Agent({
    llm: new StubLlm(opts.script),
    registry: buildRegistry(0.3), // 本测用不到 compute_response_price，随便传个封顶比例
    stores: { product: store, order: new MockOrderStore() },
    log,
    ask: opts.ask ?? (async () => 'n'),
    ui,
    maxRounds: opts.maxRounds ?? 10,
    sessionStore: new MemorySessionStore(),
    budget: Number.POSITIVE_INFINITY,
    minKeepTurns: 2,
    charsPerToken: 4,
    policy: opts.policy ?? makeDefaultPolicy(false),
    thresholds: TH,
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

// ── V-06/V-09：全链路 happy path，核心不变量——逐项各自确认，非整批一次放行 ──

test('V-06/V-09 全链路happy path：N个候选逐个独立过确认门，ask调用次数=N（非整批一次自动放行）', async () => {
  // R1/R2/R3 三个低库存候选，各自补货到 1.5x（delta 占比恰为 0.5，未超阈值，均停留 medium）。
  const products: SeedProduct[] = [
    { id: 'R1', title: 'Restock Widget A', price: 20, stock: 10 },
    { id: 'R2', title: 'Restock Widget B', price: 30, stock: 8 },
    { id: 'R3', title: 'Restock Widget C', price: 40, stock: 6 },
  ];
  let individualAsks = 0;
  const ask = async (p: string): Promise<string> => {
    if (p.includes('a/r/c')) return 'r'; // 选 review each：逐项各自确认，绝非整批一次放行
    individualAsks++;
    return 'y';
  };
  const { agent, store, readLog, cleanup } = await setup({
    products,
    script: [
      { toolCalls: [call('s1', 'get_workflow_template', { templateId: 'restock_for_promotion' })] },
      { toolCalls: [call('s2', 'find_products', { stockLt: 12 })] },
      {
        toolCalls: [
          call('w1', 'update_stock', { productId: 'R1', mode: 'absolute', value: 15 }),
          call('w2', 'update_stock', { productId: 'R2', mode: 'absolute', value: 12 }),
          call('w3', 'update_stock', { productId: 'R3', mode: 'absolute', value: 9 }),
        ],
      },
      { text: 'done' },
    ],
    ask,
  });
  const result = await agent.runTurn(agent.createSession(), 'restock low-stock items for promotion');
  assert.equal(result.stopReason, 'completed');
  assert.equal((await store.get('R1'))!.stock, 15);
  assert.equal((await store.get('R2'))!.stock, 12);
  assert.equal((await store.get('R3'))!.stock, 9);
  const logs = await readLog();
  assert.equal(logs.length, 3); // 候选数 = 写调用数
  assert.ok(logs.every((l) => l.status === 'executed'));
  // ★核心不变量：三个写各自单独问了一次确认（逐项），不是整批一次问完就都放行。
  assert.equal(individualAsks, 3);
  await cleanup();
});

// ── V-12：中途拒绝 —— 已有中断检查点使后续候选不执行，三态如实区分 ──

test('V-12 中途拒绝：第2项拒绝并中断后，第3项不执行；三态各自独立留痕，不误报 executed', async () => {
  const products: SeedProduct[] = [
    { id: 'R1', title: 'Restock Widget A', price: 20, stock: 10 },
    { id: 'R2', title: 'Restock Widget B', price: 30, stock: 8 },
    { id: 'R3', title: 'Restock Widget C', price: 40, stock: 6 },
  ];
  const controller = new AbortController();
  let individualAsks = 0;
  const ask = async (p: string): Promise<string> => {
    if (p.includes('a/r/c')) return 'r';
    individualAsks++;
    if (individualAsks === 1) return 'y'; // 第1项确认放行
    if (individualAsks === 2) {
      // 模拟用户拒绝第2项的同时中断本轮（既有检查点⑤据此拦第3项，不新写中断逻辑）。
      controller.abort();
      return 'n';
    }
    return 'y';
  };
  const { agent, store, readLog, cleanup } = await setup({
    products,
    script: [
      { toolCalls: [call('s1', 'get_workflow_template', { templateId: 'restock_for_promotion' })] },
      { toolCalls: [call('s2', 'find_products', { stockLt: 12 })] },
      {
        toolCalls: [
          call('w1', 'update_stock', { productId: 'R1', mode: 'absolute', value: 15 }),
          call('w2', 'update_stock', { productId: 'R2', mode: 'absolute', value: 12 }),
          call('w3', 'update_stock', { productId: 'R3', mode: 'absolute', value: 9 }),
        ],
      },
      { text: 'done' },
    ],
    ask,
  });
  const result = await agent.runTurn(
    agent.createSession(),
    'restock low-stock items for promotion',
    controller.signal,
  );
  assert.equal(result.stopReason, 'aborted');
  assert.equal((await store.get('R1'))!.stock, 15); // 第1项落地
  assert.equal((await store.get('R2'))!.stock, 8); // 第2项拒绝，零变更
  assert.equal((await store.get('R3'))!.stock, 6); // 第3项因中断未执行，零变更

  const logs = await readLog();
  const byId = new Map(logs.map((l) => [(l.toolCall.args as any).productId, l.status]));
  assert.equal(byId.get('R1'), 'executed');
  assert.equal(byId.get('R2'), 'cancelled');
  assert.equal(byId.get('R3'), 'cancelled'); // 未执行，且不能被误报成 executed
  assert.equal(logs.filter((l) => l.status === 'executed').length, 1);
  assert.equal(logs.filter((l) => l.status === 'cancelled').length, 2);
  await cleanup();
});

// ── V-13：审计字段完整性 —— 模板驱动写与普通写的日志字段集合一致 ──

test('V-13 审计字段完整性：模板驱动的 update_stock 写与非模板驱动的写，日志字段集合一致', async () => {
  const products: SeedProduct[] = [{ id: 'R1', title: 'Restock Widget A', price: 20, stock: 10 }];

  // 场景 A：经模板 get_workflow_template → find_products → update_stock。
  const {
    agent: agentA,
    readLog: readLogA,
    cleanup: cleanupA,
  } = await setup({
    products,
    script: [
      { toolCalls: [call('s1', 'get_workflow_template', { templateId: 'restock_for_promotion' })] },
      { toolCalls: [call('s2', 'find_products', { stockLt: 12 })] },
      { toolCalls: [call('w1', 'update_stock', { productId: 'R1', mode: 'absolute', value: 15 })] },
      { text: 'done' },
    ],
    ask: async () => 'y',
  });
  await agentA.runTurn(agentA.createSession(), 'restock via template');
  const logsA = await readLogA();
  await cleanupA();

  // 场景 B：不经模板，直接发同一个既有写工具。
  const {
    agent: agentB,
    readLog: readLogB,
    cleanup: cleanupB,
  } = await setup({
    products,
    script: [
      { toolCalls: [call('w1', 'update_stock', { productId: 'R1', mode: 'absolute', value: 15 })] },
      { text: 'done' },
    ],
    ask: async () => 'y',
  });
  await agentB.runTurn(agentB.createSession(), 'set stock directly');
  const logsB = await readLogB();
  await cleanupB();

  assert.equal(logsA.length, 1);
  assert.equal(logsB.length, 1);
  assert.equal(logsA[0].status, 'executed');
  assert.equal(logsB[0].status, 'executed');

  const keysA = Object.keys(logsA[0]).sort();
  const keysB = Object.keys(logsB[0]).sort();
  assert.deepEqual(keysA, keysB); // 字段集合一致——模板驱动没有漏记字段

  // 双保险：确认关键字段确实存在（不是恰好两边都空）。
  for (const k of ['timestamp', 'rawInstruction', 'toolCall', 'before', 'after', 'status', 'risk', 'decision']) {
    assert.ok(keysA.includes(k), `expected field missing: ${k}`);
  }
});

// ── V-14：失败三态一致性 —— store 业务错误的写记 failed，不吞、不误报，其余候选独立执行 ──

test('V-14 失败三态：store 业务错误的写记 failed（不吞、不误报为 executed），其余候选各自独立执行', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'restockfail-'));
  const products: SeedProduct[] = [
    { id: 'R1', title: 'Restock Widget A', price: 20, stock: 10 },
    { id: 'R2', title: 'Restock Widget B', price: 30, stock: 8 },
  ];
  const base = await makeSeedStore(dir, products);
  let setStockCalls = 0;
  const failingStore: ProductStore = {
    get: (id) => base.get(id),
    setPrice: (id, price) => base.setPrice(id, price),
    setStock: async (id, stock) => {
      setStockCalls++;
      if (id === 'R2') throw new Error('Simulated platform rejection for R2');
      return base.setStock(id, stock);
    },
    adjustStock: (id, delta) => base.adjustStock(id, delta),
    reset: () => base.reset(),
    list: (o) => base.list(o),
    create: (draft) => base.create(draft),
  };

  const { agent, store, readLog, cleanup } = await setup({
    store: failingStore,
    script: [
      { toolCalls: [call('s1', 'get_workflow_template', { templateId: 'restock_for_promotion' })] },
      { toolCalls: [call('s2', 'find_products', { stockLt: 12 })] },
      {
        toolCalls: [
          call('w1', 'update_stock', { productId: 'R1', mode: 'absolute', value: 15 }),
          call('w2', 'update_stock', { productId: 'R2', mode: 'absolute', value: 12 }),
        ],
      },
      { text: 'done' },
    ],
    ask: async (p) => (p.includes('a/r/c') ? 'a' : 'yes'), // approve all：两项都放行，差异只来自 store 层
  });

  await agent.runTurn(agent.createSession(), 'restock low-stock items for promotion');

  assert.equal(setStockCalls, 2); // 两项各自独立尝试（写严格串行，但都被调用，非因前者失败就跳过后者）
  assert.equal((await store.get('R1'))!.stock, 15); // R1 独立成功
  assert.equal((await store.get('R2'))!.stock, 8); // R2 失败，零变更

  const logs = await readLog();
  const byId = new Map(logs.map((l) => [(l.toolCall.args as any).productId, l]));
  assert.equal(byId.get('R1')!.status, 'executed');
  assert.equal(byId.get('R2')!.status, 'failed'); // 业务错误 → failed，不是 cancelled，也绝非 executed
  assert.ok(!!byId.get('R2')!.error);

  await rm(dir, { recursive: true, force: true });
  await cleanup();
});
