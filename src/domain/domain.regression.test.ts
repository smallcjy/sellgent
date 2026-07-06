/**
 * 领域层回归基线（v0.4.0 实现计划 §4.4 / §3 / 验收 V-12）—— 统一编号 DR-01~DR-06。
 *
 * 对标 v0.3.0 适配层 R-01~R-12 / v0.1.0 内核回归基线：把 v0.3.1（商品域）+ v0.3.2（订单域）+
 * v0.3.3（模板层）+ v0.4.0（跨域）分散的领域能力，汇总成一份编号连续、可引用、无凭证 CI 可重放的
 * 「领域意图→工具序列→模板编排→确认门→OperationLog」全链路基线。
 *
 * 本文件只新增测试，不改任何生产代码（gate.ts / loop.ts / 已冻结契约一律不动）。既有分散集成测
 * （findProducts.test.ts / orderIntent.test.ts / restock.integration.test.ts /
 * priceResponse.integration.test.ts）保留不删——本文件用同构 StubLlm + Mock store + 脚本化 ask
 * 重放各场景骨架，不 import 既有测试内部私有件。
 *
 * DR-05 / DR-06 为 v0.4.0 新增的跨域场景（competitor_price_response 触达订单域）。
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
import type { OrderStore } from '../domain/orderStore.js';
import { buildRegistry } from '../tools/index.js';
import { OperationLog, type OperationLogEntry } from '../logging/operationLog.js';
import type { SessionStore } from '../session/sessionStore.js';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { makeDefaultPolicy, makeLenientPolicy, type Policy } from '../agent/policy.js';
import { RejectStreak } from '../agent/rejectStreak.js';
import { gateDecision, type RiskThresholds } from '../agent/gate.js';
import { fulfillOrderTool } from '../tools/fulfillOrder.js';
import { findOrdersTool } from '../domain/intent/orderIntent.js';
import type { StoreBundle } from '../tools/registry.js';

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
  async create() { return { id: 'stub' }; }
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

function scriptedAsk(answers: string[]): (p: string) => Promise<string> {
  const log: string[] = [];
  let i = 0;
  const fn = async (p: string) => {
    log.push(p);
    return answers[i++] ?? answers[answers.length - 1] ?? 'n';
  };
  (fn as any).log = log;
  return fn;
}

/**
 * Proxy 包装真实 MockOrderStore：记录任何方法调用名，供断言跨域「读两域但零写」——
 * 跨域步骤合法读订单域（orderCalls 含 listOrders），但绝不出现任何写方法。
 */
function makeOrderSpy(): { store: OrderStore; calls: string[] } {
  const real = new MockOrderStore();
  const calls: string[] = [];
  const store = new Proxy(real, {
    get(target, prop, receiver) {
      const orig = Reflect.get(target, prop, receiver);
      if (typeof orig === 'function') {
        return (...args: unknown[]) => {
          calls.push(String(prop));
          return (orig as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return orig;
    },
  }) as OrderStore;
  return { store, calls };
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
  products: SeedProduct[];
  ask?: (p: string) => Promise<string>;
  policy?: Policy;
  maxRounds?: number;
}) {
  const dir = await mkdtemp(join(tmpdir(), 'domainreg-'));
  const store = await makeSeedStore(dir, opts.products);
  const { store: orderStore, calls: orderCalls } = makeOrderSpy();
  const logPath = join(dir, 'ops.jsonl');
  const log = new OperationLog(logPath);
  const ui = collectUI();
  const agent = new Agent({
    llm: new StubLlm(opts.script),
    registry: buildRegistry(0.3),
    stores: { product: store, order: orderStore },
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
  return { store, orderCalls, agent, ui, readLog, cleanup };
}

// ── DR-01 商品域筛选 + 批量写（v0.3.1）：筛选候选正确；批量写逐个过确认门 ──

test('DR-01 商品域筛选 + 批量写：候选正确、批量写逐个过确认门（ask 次数 = 候选数）', async () => {
  const products: SeedProduct[] = [
    { id: 'R1', title: 'Widget A', price: 20, stock: 10 },
    { id: 'R2', title: 'Widget B', price: 30, stock: 8 },
  ];
  let individualAsks = 0;
  const ask = async (p: string): Promise<string> => {
    if (p.includes('a/r/c')) return 'r'; // review each：逐项确认，非整批一次放行
    individualAsks++;
    return 'y';
  };
  const { agent, store, readLog, cleanup } = await setup({
    products,
    script: [
      { toolCalls: [call('s1', 'find_products', { stockLt: 12 })] },
      {
        toolCalls: [
          call('w1', 'update_stock', { productId: 'R1', mode: 'absolute', value: 15 }),
          call('w2', 'update_stock', { productId: 'R2', mode: 'absolute', value: 12 }),
        ],
      },
      { text: 'done' },
    ],
    ask,
  });
  await agent.runTurn(agent.createSession(), 'restock low-stock items');
  assert.equal((await store.get('R1'))!.stock, 15);
  assert.equal((await store.get('R2'))!.stock, 12);
  const logs = await readLog();
  assert.equal(logs.length, 2); // 候选数 = 写数
  assert.equal(individualAsks, 2); // 逐个过确认门
  await cleanup();
});

// ── DR-02 订单域筛选 + 批量履约（v0.3.2）：履约候选正确、逐个过确认门、履约不可逆 ──
//
// 组织说明：DR-02 忠实复述其来源（orderIntent.test.ts 的 find_orders 候选筛选 +
// fulfillGate.integration.test.ts 的 gateDecision 级 MOAT 断言）。履约写不走完整
// Agent 循环——fulfill_order 的 loadCurrent 恒返回 undefined，其确认门语义由裁决管线
// gateDecision 在 current=undefined 下的 fail-closed 决定，来源测试即在此层断言（v0.4.0
// 内核字节冻结，不为回归基线改动内核 snapshot 语义）。

test('DR-02 订单域筛选：find_orders 只读筛出未履约候选，绝不调 fulfillOrder 写方法', async () => {
  // find_orders 走只读 listOrders 筛候选、产候选清单，物理上零写能力（不变量 8 同构）。
  const { store: orderStore, calls } = makeOrderSpy();
  const raw = await findOrdersTool.handler(
    { status: 'unfulfilled' },
    { product: undefined as never, order: orderStore },
  );
  const out = JSON.parse(raw as string);
  assert.ok(out.count >= 1, '至少筛出一个未履约候选（种子 #1001）');
  assert.ok(
    out.candidates.every((o: { status: string }) => o.status === 'unfulfilled'),
    '候选均为 unfulfilled',
  );
  // 只读：只调 listOrders，绝无 fulfillOrder 等写方法（find_orders 结构红线）。
  assert.ok(calls.includes('listOrders'), 'find_orders 走只读 listOrders');
  assert.ok(!calls.includes('fulfillOrder'), 'find_orders 绝不调 fulfillOrder 写方法');
});

test('DR-02 批量履约 MOAT：fulfill_order 经 gateDecision 在最宽松策略下仍被强制 double_confirm（不可逆兜底）', () => {
  // 履约不可逆 → baseRisk high + loadCurrent()=>undefined → fail-closed 升 high + 命中硬门。
  // 即便 YOLO 策略对一切 auto_approve，gate.ts 后置改写仍强制 double_confirm（不变量 3 同构）。
  const yolo: Policy = { decide: () => 'auto_approve' };
  const result = gateDecision(fulfillOrderTool, { orderId: '1001' }, undefined, yolo, TH);
  assert.equal(result.effectiveRisk, 'high'); // !current → 兜底升 high
  assert.equal(result.sensitive, true); // 命中硬门
  assert.equal(result.decision, 'double_confirm'); // YOLO 的 auto_approve 被后置强制改写
  // 对照：宽松策略也绝不静默放行（非 auto_approve）。
  const lenient = gateDecision(fulfillOrderTool, { orderId: '1001' }, undefined, makeLenientPolicy(), TH);
  assert.notEqual(lenient.decision, 'auto_approve');
});

// ── DR-03 大促备货模板端到端（v0.3.3）：查表→筛选→批量补货→汇总，确认门次数 = 候选数 ──

test('DR-03 大促备货模板端到端：查表→筛选→批量补货→汇总，确认门触发次数 = 候选数', async () => {
  const products: SeedProduct[] = [
    { id: 'R1', title: 'Widget A', price: 20, stock: 10 },
    { id: 'R2', title: 'Widget B', price: 30, stock: 8 },
  ];
  let individualAsks = 0;
  const ask = async (p: string): Promise<string> => {
    if (p.includes('a/r/c')) return 'r';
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
        ],
      },
      { text: 'done' },
    ],
    ask,
  });
  await agent.runTurn(agent.createSession(), 'restock for promotion');
  assert.equal((await store.get('R1'))!.stock, 15);
  const logs = await readLog();
  assert.equal(logs.length, 2);
  assert.equal(individualAsks, 2); // 确认门次数 = 候选数
  await cleanup();
});

// ── DR-04 竞品降价响应（商品域内，v0.3.3）：查表→筛选→算价→改价→库存快照 ──
//    作为 DR-05 的对照基线：温和跌幅（10%），改价停留 medium / confirm，全程零访问订单域。

test('DR-04 竞品降价响应（商品域内）：改价停留 medium/confirm，全程零访问订单域', async () => {
  const ask = scriptedAsk(['y']);
  const { agent, store, orderCalls, readLog, cleanup } = await setup({
    products: [{ id: 'P100', title: 'Test Widget', price: 100, stock: 50 }],
    script: [
      { toolCalls: [call('s1', 'get_workflow_template', { templateId: 'competitor_price_response' })] },
      { toolCalls: [call('s2', 'find_products', { priceBetween: [90, 110] })] },
      { toolCalls: [call('s3', 'compute_response_price', { currentPrice: 100, competitorPrice: 90 })] },
      { toolCalls: [call('s4', 'update_price', { productId: 'P100', newPrice: 90 })] }, // 跌 10%
      { toolCalls: [call('s5', 'assess_stock_impact', { productIds: ['P100'] })] },
      { text: 'done' },
    ],
    ask,
  });
  await agent.runTurn(agent.createSession(), 'respond to competitor at 90');
  assert.equal((await store.get('P100'))!.price, 90);
  const logs = await readLog();
  const priceLog = logs.find((l) => l.toolCall.name === 'update_price')!;
  assert.equal(priceLog.risk, 'medium');
  assert.equal(priceLog.decision, 'confirm');
  assert.equal(orderCalls.length, 0); // 商品域内版本全程零访问订单域
  await cleanup();
});

// ── DR-05 ★竞品降价响应（本版新增跨域）：改价→库存快照→受影响未履约订单清单 ──
//    改价这一步的确认门行为与 DR-04 逐字节一致（跨域步骤在改价后只读执行，不改变改价决策，V-04）。
//    产品 id 用 'SKU-MOUSE'（normalize 后 variant.sku = 'SKU-MOUSE'）→ 命中 MockOrderStore
//    的未履约订单 #1001（lineItem sku = 'SKU-MOUSE'）。

test('DR-05 跨域端到端：改价确认门行为与 DR-04 逐字节一致；跨域步骤只读访问订单域（仅 listOrders）', async () => {
  const ask = scriptedAsk(['y']);
  const { agent, store, orderCalls, readLog, cleanup } = await setup({
    products: [{ id: 'SKU-MOUSE', title: 'Wireless Mouse', price: 100, stock: 50 }],
    script: [
      { toolCalls: [call('s1', 'get_workflow_template', { templateId: 'competitor_price_response' })] },
      { toolCalls: [call('s2', 'find_products', { priceBetween: [90, 110] })] },
      { toolCalls: [call('s3', 'compute_response_price', { currentPrice: 100, competitorPrice: 90 })] },
      { toolCalls: [call('s4', 'update_price', { productId: 'SKU-MOUSE', newPrice: 90 })] }, // 跌 10%，与 DR-04 同
      { toolCalls: [call('s5', 'assess_stock_impact', { productIds: ['SKU-MOUSE'] })] },
      { toolCalls: [call('s6', 'assess_order_impact', { productIds: ['SKU-MOUSE'] })] }, // ★本版新增跨域步
      { text: 'done' },
    ],
    ask,
  });
  await agent.runTurn(agent.createSession(), 'respond and assess order impact');
  assert.equal((await store.get('SKU-MOUSE'))!.price, 90);
  const logs = await readLog();
  const priceLog = logs.find((l) => l.toolCall.name === 'update_price')!;
  // ★改价这一步与 DR-04 逐字节一致：跨域步骤在改价后执行，不改变改价定级 / 确认强度（NF-1.2 / V-04）。
  assert.equal(priceLog.risk, 'medium');
  assert.equal(priceLog.decision, 'confirm');
  // ★跨域读两域但零写：订单域被合法只读访问（listOrders），绝无任何写方法（不变量 1 运行期证据）。
  assert.ok(orderCalls.length > 0, '跨域步骤确实读了订单域');
  assert.ok(
    orderCalls.every((c) => c === 'listOrders'),
    `订单域仅 listOrders 被调用，实际：${orderCalls.join(',')}`,
  );
  await cleanup();
});

// ── DR-06 ★跨域场景下硬门仍打不穿（本版新增）：超硬门阈值的改价仍被强制 double_confirm ──
//    逐字节复用 v0.3.3 priceResponse.integration.test.ts V-10 判据：即便策略 YOLO 全 auto_approve，
//    gate.ts 硬门后置改写仍强制人工二次确认；跨域步骤存在也不改变这一红线（NF-1.3 / V-05）。

test('DR-06 跨域场景硬门打不穿：超阈值改价（跌 80% > 硬门 70%）仍强制 double_confirm，YOLO 也拦不住，第二道未过则零变更', async () => {
  const yolo: Policy = { decide: () => 'auto_approve' };
  const ask = scriptedAsk(['y', 'n']); // 第二道未过 → 零变更
  const { agent, store, orderCalls, readLog, cleanup } = await setup({
    products: [{ id: 'SKU-MOUSE', title: 'Wireless Mouse', price: 100, stock: 50 }],
    script: [
      { toolCalls: [call('s1', 'get_workflow_template', { templateId: 'competitor_price_response' })] },
      { toolCalls: [call('s2', 'find_products', { priceBetween: [90, 110] })] },
      { toolCalls: [call('s3', 'compute_response_price', { currentPrice: 100, competitorPrice: 60 })] },
      { toolCalls: [call('s4', 'update_price', { productId: 'SKU-MOUSE', newPrice: 20 })] }, // 跌 80% > 硬门 70%
      { toolCalls: [call('s5', 'assess_order_impact', { productIds: ['SKU-MOUSE'] })] }, // ★跨域步存在
      { text: 'done' },
    ],
    ask,
    policy: yolo,
  });
  await agent.runTurn(agent.createSession(), 'match aggressively then assess');
  assert.equal((await store.get('SKU-MOUSE'))!.price, 100); // 零变更：跨域步骤存在也打不穿硬门
  assert.equal((ask as any).log.length, 2); // 走了两道确认（double_confirm），非策略给的单道 auto_approve
  const logs = await readLog();
  const priceLog = logs.find((l) => l.toolCall.name === 'update_price')!;
  assert.equal(priceLog.status, 'cancelled');
  assert.equal(priceLog.risk, 'high'); // 跌幅 80% > 高危阈值 50%
  assert.equal(priceLog.decision, 'double_confirm'); // ★策略 auto_approve 被硬门后置强制改写
  // 硬门在 update_price 步骤被拦，assess_order_impact 未执行（改价失败后 LLM 脚本才轮到它）——
  // 此处不强断言 orderCalls，聚焦硬门红线（与 DR-05 分工）。
  void orderCalls;
  await cleanup();
});
