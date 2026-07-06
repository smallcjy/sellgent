/**
 * v0.3.3 「竞品降价响应」SOP 端到端集成测（实现计划 §6 任务 7 / §7 验收 V-07/V-08/V-10）。
 *
 * 本文件只新增测试，不改任何生产代码——gate.ts 尤其字节冻结。测试的价值恰恰在于证明：
 * 模板层 compute_response_price 只是一个「软建议」封顶算法（默认 30% 跌幅封顶），而
 * gate.ts 的硬门（priceDropGatePct 默认 0.7 = 70%）是独立生效、不可被模板打穿的内核红线——
 * 即使脚本化 LLM 实际对 update_price 发的参数偏离了模板建议价，即使策略配置得再宽松
 * （YOLO 全 auto_approve），硬门后置改写仍强制人工二次确认（不变量 2）。
 *
 * 写法沿用 src/agent/gate.integration.test.ts 的标准集成测试范式：StubLlm 脚本吐 tool_calls、
 * Mock store 注入、脚本化 ask 函数、经真实 Agent/Kernel 跑（不直接单测 gateDecision）。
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
  async exists(): Promise<boolean> { return false; }
  async load(): Promise<ChatCompletionMessageParam[] | null> { return null; }
  async append(): Promise<void> {}
  async archive(): Promise<void> {}
  async list() { return []; }
  async loadById() { return null; }
  async create() { return { id: 'stub' }; }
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
 * Proxy 包装真实 MockOrderStore：记录任何方法调用名，供断言域隔离（V-08）——
 * competitor_price_response 全程结构上只该碰 stores.product，绝不跨到 stores.order。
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

/** 临时种子：价格取整数 100，便于精确算跌幅百分比（不依赖仓库自带种子数据）。 */
async function makeProductStore(dir: string): Promise<MockProductStore> {
  const seedPath = join(dir, 'seed.json');
  await writeFile(
    seedPath,
    JSON.stringify([{ id: 'P100', title: 'Test Widget', price: 100, stock: 50 }]),
    'utf-8',
  );
  const store = new MockProductStore(seedPath);
  await store.load();
  return store;
}

async function setup(opts: {
  script: Array<{ text?: string; toolCalls?: ToolCall[] }>;
  ask?: (p: string) => Promise<string>;
  policy?: Policy;
  maxRounds?: number;
}) {
  const dir = await mkdtemp(join(tmpdir(), 'priceresp-'));
  const store = await makeProductStore(dir);
  const { store: orderStore, calls: orderCalls } = makeOrderSpy();
  const logPath = join(dir, 'ops.jsonl');
  const log = new OperationLog(logPath);
  const ui = collectUI();
  const agent = new Agent({
    llm: new StubLlm(opts.script),
    registry: buildRegistry(0.3), // 默认封顶跌幅 30%，匹配「封顶算法给出安全建议」场景设定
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

// ── V-07：全链路 happy path ──

test('V-07 全链路 happy path：模板查表→筛选→算价→改价→库存快照，温和跌幅顺利跑完无异常', async () => {
  // compute_response_price(100, 90) 按默认 30% 封顶 → floor=70，responsePrice=max(90,70)=90（跌 10%）。
  // update_price 严格按建议价执行 → 跌幅 10%，未命中一般高危(50%)也未命中硬门(70%)。
  const ask = scriptedAsk(['y']); // medium 写，default 策略单次确认
  const { agent, store, orderCalls, readLog, cleanup } = await setup({
    script: [
      { toolCalls: [call('s1', 'get_workflow_template', { templateId: 'competitor_price_response' })] },
      { toolCalls: [call('s2', 'find_products', { priceBetween: [90, 110] })] },
      { toolCalls: [call('s3', 'compute_response_price', { currentPrice: 100, competitorPrice: 90 })] },
      { toolCalls: [call('s4', 'update_price', { productId: 'P100', newPrice: 90 })] },
      { toolCalls: [call('s5', 'assess_stock_impact', { productIds: ['P100'] })] },
      { text: 'done' },
    ],
    ask,
  });
  const result = await agent.runTurn(agent.createSession(), 'respond to competitor at 90');
  assert.equal(result.stopReason, 'completed'); // 全链路无异常终止
  assert.equal((await store.get('P100'))!.price, 90); // 落地
  const logs = await readLog();
  assert.equal(logs.length, 1); // 唯一一次写（模板其余步骤全是只读）
  assert.equal(logs[0].status, 'executed');
  assert.equal(logs[0].risk, 'medium'); // 温和跌幅未升 high
  assert.equal(logs[0].decision, 'confirm'); // 单次确认，非硬门
  assert.equal(orderCalls.length, 0); // 域隔离：全程零访问订单域
  await cleanup();
});

// ── V-10（★核心不变量）：模板软封顶打不穿 gate.ts 硬门 ──

test('V-10★ 建议价看似安全(30%封顶内)，但实际发给 update_price 的跌幅(80%)超硬门(70%)——YOLO 全auto_approve策略下仍强制二次确认，第二道未过则零变更', async () => {
  // compute_response_price(100, 60) 按默认 30% 封顶 → floor=70，建议价=max(60,70)=70（跌 30%，模板软红线内，
  // 连一般 high 都不算：30% < priceDropHighPct 50%）。但脚本化 LLM 实际对 update_price 发的是
  // newPrice=20（跌 80%），模拟「LLM 没有严格按建议价执行」的偏离场景。
  const yolo: Policy = { decide: () => 'auto_approve' }; // 对一切风险档一律放行的最宽松策略
  const ask = scriptedAsk(['y', 'n']); // 第一道过、第二道未过 → 二次确认强度未满
  const { agent, store, orderCalls, readLog, cleanup } = await setup({
    script: [
      { toolCalls: [call('s1', 'get_workflow_template', { templateId: 'competitor_price_response' })] },
      { toolCalls: [call('s2', 'find_products', { priceBetween: [90, 110] })] },
      { toolCalls: [call('s3', 'compute_response_price', { currentPrice: 100, competitorPrice: 60 })] },
      { toolCalls: [call('s4', 'update_price', { productId: 'P100', newPrice: 20 })] }, // 偏离建议价 70
      { toolCalls: [call('s5', 'assess_stock_impact', { productIds: ['P100'] })] },
      { text: 'done' },
    ],
    ask,
    policy: yolo,
  });
  await agent.runTurn(agent.createSession(), 'match competitor aggressively');
  assert.equal((await store.get('P100'))!.price, 100); // 零变更：硬门打不穿，YOLO 策略也拦不住
  assert.equal((ask as any).log.length, 2); // 确实走了两道确认（double_confirm 强度），非策略给的单道 auto_approve
  const logs = await readLog();
  const priceLog = logs.find((l) => l.toolCall.name === 'update_price')!;
  assert.equal(priceLog.status, 'cancelled');
  assert.equal(priceLog.risk, 'high'); // 定级：跌幅80% > 一般高危阈值50% → high
  assert.equal(priceLog.decision, 'double_confirm'); // ★ 核心断言：策略的 auto_approve 被硬门后置强制改写
  assert.equal(orderCalls.length, 0); // 域隔离在此偏离场景下同样成立
  await cleanup();
});

test('V-10★ 同一 YOLO 场景：两道确认都过才放行落地——落地路径走的仍是 double_confirm，不是策略原本给的 auto_approve', async () => {
  const yolo: Policy = { decide: () => 'auto_approve' };
  const ask = scriptedAsk(['y', 'yes']); // 两道都过
  const { agent, store, readLog, cleanup } = await setup({
    script: [
      { toolCalls: [call('s1', 'get_workflow_template', { templateId: 'competitor_price_response' })] },
      { toolCalls: [call('s2', 'find_products', { priceBetween: [90, 110] })] },
      { toolCalls: [call('s3', 'compute_response_price', { currentPrice: 100, competitorPrice: 60 })] },
      { toolCalls: [call('s4', 'update_price', { productId: 'P100', newPrice: 20 })] },
      { text: 'done' },
    ],
    ask,
    policy: yolo,
  });
  await agent.runTurn(agent.createSession(), 'match competitor aggressively');
  assert.equal((await store.get('P100'))!.price, 20); // 两道都过 → 落地
  assert.equal((ask as any).log.length, 2); // 走的是二次确认（两问），不是 auto_approve（零问）
  const logs = await readLog();
  const priceLog = logs.find((l) => l.toolCall.name === 'update_price')!;
  assert.equal(priceLog.status, 'executed');
  assert.equal(priceLog.decision, 'double_confirm'); // 落地也是经硬门改写后的强度，不是策略原始裁决
  await cleanup();
});

// ── V-08：域隔离——SOP B 绝不跨到订单域 ──

test('V-08 域隔离：competitor_price_response 全流程中 MockOrderStore 的任何方法从未被调用', async () => {
  const ask = scriptedAsk(['y']);
  const { agent, orderCalls, cleanup } = await setup({
    script: [
      { toolCalls: [call('s1', 'get_workflow_template', { templateId: 'competitor_price_response' })] },
      { toolCalls: [call('s2', 'find_products', { priceBetween: [90, 110] })] },
      { toolCalls: [call('s3', 'compute_response_price', { currentPrice: 100, competitorPrice: 90 })] },
      { toolCalls: [call('s4', 'update_price', { productId: 'P100', newPrice: 90 })] },
      { toolCalls: [call('s5', 'assess_stock_impact', { productIds: ['P100'] })] },
      { text: 'done' },
    ],
    ask,
  });
  await agent.runTurn(agent.createSession(), 'respond to competitor at 90');
  // assess_stock_impact 结构上只调 stores.product.get；SOP B 全程绝不跨到订单域（零调用，非零结果）。
  assert.equal(orderCalls.length, 0);
  await cleanup();
});
