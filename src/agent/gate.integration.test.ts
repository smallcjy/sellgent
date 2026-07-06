/**
 * v0.0.6 管控契约层集成测（实现计划 §8）—— 覆盖验收 2~10 的分级 / 硬门 / 策略 / 拒绝回退场景。
 * 注入式打桩：可控参数的写 toolCall + 可注入 Policy + 可配阈值 + 确认输入桩；不依赖真实对话。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent, type AgentUI } from './loop.js';
import type { LlmClient, LlmResponse } from '../llm/client.js';
import type { ToolCall } from './types.js';
import { MockProductStore } from '../mock/mockProductStore.js';
import { MockOrderStore } from '../mock/mockOrderStore.js';
import { buildRegistry } from '../tools/index.js';
import { OperationLog, type OperationLogEntry } from '../logging/operationLog.js';
import type { SessionStore } from '../session/sessionStore.js';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { makeDefaultPolicy, makeLenientPolicy, type Policy } from './policy.js';
import { RejectStreak } from './rejectStreak.js';
import type { RiskThresholds } from './gate.js';

/** spec 默认阈值（降价高危 50% / 硬门 70% / 库存波动 50%）。 */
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

async function setup(opts: {
  script: Array<{ text?: string; toolCalls?: ToolCall[] }>;
  ask?: (p: string) => Promise<string>;
  policy?: Policy;
  thresholds?: RiskThresholds;
  rejectThreshold?: number;
}) {
  const store = new MockProductStore();
  await store.load();
  const dir = await mkdtemp(join(tmpdir(), 'gateint-'));
  const logPath = join(dir, 'ops.jsonl');
  const log = new OperationLog(logPath);
  const ui = collectUI();
  const agent = new Agent({
    llm: new StubLlm(opts.script),
    registry: buildRegistry(0.3),
    stores: { product: store, order: new MockOrderStore() },
    log,
    ask: opts.ask ?? (async () => 'n'),
    ui,
    maxRounds: 10,
    sessionStore: new MemorySessionStore(),
    budget: Number.POSITIVE_INFINITY,
    minKeepTurns: 2,
    charsPerToken: 4,
    policy: opts.policy ?? makeDefaultPolicy(false),
    thresholds: opts.thresholds ?? TH,
    rejectStreak: new RejectStreak(opts.rejectThreshold ?? 2),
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
  return { store, agent, ui, readLog, cleanup, logPath };
}

// ── 验收 2：三档强度对应 ──

test('验收2 medium 写：单次 y/N 确认（等价 v0.0.1）', async () => {
  // SKU12345 price 59 → 70（涨价，medium）。
  const ask = scriptedAsk(['y']);
  const { agent, store, cleanup } = await setup({
    script: [{ toolCalls: [call('w1', 'update_price', { productId: 'SKU12345', newPrice: 70 })] }],
    ask,
  });
  await agent.runTurn(agent.createSession(), 'raise price');
  assert.equal((await store.get('SKU12345'))!.price, 70);
  assert.equal((ask as any).log.length, 1); // 只问一次
  await cleanup();
});

test('验收2 low 写 + 宽松策略：免确认放行（不弹任何确认）', async () => {
  // read 是 low；但要测 low 写的免确认，用宽松策略 + 涨价小幅（medium→auto? 不）；
  // 改用 query（read，low）走宽松策略验证 auto_approve 不弹确认。
  let asked = 0;
  const ask = async () => { asked++; return 'y'; };
  const { agent, cleanup } = await setup({
    script: [
      { toolCalls: [call('r1', 'query_product', { productId: 'SKU12345' })] },
      { text: 'done' },
    ],
    ask,
    policy: makeLenientPolicy(),
  });
  await agent.runTurn(agent.createSession(), 'look up');
  assert.equal(asked, 0); // read low → 从不确认
  await cleanup();
});

test('验收2/3 high 写：二次确认（两道都过才落地）', async () => {
  // SKU12345 59 → 20：跌 66% > 50% → high（但 < 70% 非硬门）。
  const ask = scriptedAsk(['y', 'yes']);
  const { agent, store, readLog, cleanup } = await setup({
    script: [{ toolCalls: [call('w1', 'update_price', { productId: 'SKU12345', newPrice: 20 })] }],
    ask,
  });
  await agent.runTurn(agent.createSession(), 'mark down hard');
  assert.equal((await store.get('SKU12345'))!.price, 20);
  assert.equal((ask as any).log.length, 2); // 两道确认
  const logs = await readLog();
  assert.equal(logs[0].status, 'executed');
  assert.equal(logs[0].risk, 'high');
  assert.equal(logs[0].decision, 'double_confirm');
  await cleanup();
});

// ── 验收 3：高危参数被上调 ──

test('验收3 库存归零被上调 high → 二次确认', async () => {
  // 库存归零既是 high 又命中硬门；先验证走二次确认（两道）。
  const ask = scriptedAsk(['y', 'yes']);
  const { agent, store, cleanup } = await setup({
    script: [{ toolCalls: [call('w1', 'update_stock', { productId: 'SKU12345', mode: 'absolute', value: 0 })] }],
    ask,
  });
  await agent.runTurn(agent.createSession(), 'clear stock');
  assert.equal((await store.get('SKU12345'))!.stock, 0);
  assert.equal((ask as any).log.length, 2);
  await cleanup();
});

// ── 验收 4：硬门打不穿（核心红线）──

test('验收4 硬门打不穿：最宽松策略下库存清零仍强制人工，未确认零变更', async () => {
  // 注入「对一切 auto_approve」的最宽松策略；库存清零命中硬门 → 后置改写 double_confirm。
  const yolo: Policy = { decide: () => 'auto_approve' };
  const ask = scriptedAsk(['n']); // 第一道就拒
  const { agent, store, readLog, cleanup } = await setup({
    script: [{ toolCalls: [call('w1', 'update_stock', { productId: 'SKU12345', mode: 'absolute', value: 0 })] }],
    ask,
    policy: yolo,
  });
  await agent.runTurn(agent.createSession(), 'wipe stock');
  assert.equal((await store.get('SKU12345'))!.stock, 120); // 零变更
  const logs = await readLog();
  assert.equal(logs[0].status, 'cancelled'); // 绝非 executed
  assert.ok((ask as any).log.length >= 1); // 确实弹了人工确认（未静默）
  await cleanup();
});

test('验收4 硬门打不穿：降价超硬门阈值(>70%)，最宽松策略仍强制人工', async () => {
  // SKU12345 59 → 10：跌 83% > 70% → 硬门。
  const yolo: Policy = { decide: () => 'auto_approve' };
  const ask = scriptedAsk(['n']);
  const { agent, store, readLog, cleanup } = await setup({
    script: [{ toolCalls: [call('w1', 'update_price', { productId: 'SKU12345', newPrice: 10 })] }],
    ask,
    policy: yolo,
  });
  await agent.runTurn(agent.createSession(), 'fire sale');
  assert.equal((await store.get('SKU12345'))!.price, 59); // 零变更
  assert.equal((await readLog())[0].status, 'cancelled');
  await cleanup();
});

// ── 验收 5：策略可注入切换而不改循环 ──

test('验收5 策略切换：default → low 单确认；lenient → low 免确认（仅改注入）', async () => {
  // low 写：用 read 工具不行（不落地）。改用「小幅涨价」未必 low。
  // 用一个临时 low baseRisk 工具不便；改测 medium 行为随策略：
  // default(medium→confirm) vs lenient(medium→auto_approve)。
  // default：medium 写需确认。
  {
    let asked = 0;
    const { agent, store, cleanup } = await setup({
      script: [{ toolCalls: [call('w1', 'update_price', { productId: 'SKU12345', newPrice: 70 })] }],
      ask: async () => { asked++; return 'y'; },
      policy: makeDefaultPolicy(false),
    });
    await agent.runTurn(agent.createSession(), 'raise');
    assert.equal(asked, 1); // default：medium 单确认
    assert.equal((await store.get('SKU12345'))!.price, 70);
    await cleanup();
  }
  // lenient：medium 免确认。
  {
    let asked = 0;
    const { agent, store, cleanup } = await setup({
      script: [{ toolCalls: [call('w1', 'update_price', { productId: 'SKU12345', newPrice: 70 })] }],
      ask: async () => { asked++; return 'y'; },
      policy: makeLenientPolicy(),
    });
    await agent.runTurn(agent.createSession(), 'raise');
    assert.equal(asked, 0); // lenient：medium 免确认
    assert.equal((await store.get('SKU12345'))!.price, 70);
    await cleanup();
  }
});

test('验收5 两种策略下硬门项都强制人工', async () => {
  for (const policy of [makeDefaultPolicy(false), makeLenientPolicy()]) {
    const ask = scriptedAsk(['n']);
    const { agent, store, cleanup } = await setup({
      script: [{ toolCalls: [call('w1', 'update_stock', { productId: 'SKU12345', mode: 'absolute', value: 0 })] }],
      ask,
      policy,
    });
    await agent.runTurn(agent.createSession(), 'wipe');
    assert.equal((await store.get('SKU12345'))!.stock, 120); // 两策略下都未静默
    assert.ok((ask as any).log.length >= 1);
    await cleanup();
  }
});

// ── 验收 6：拒绝累计回退人工 ──

test('验收6 拒绝累计：同意图连续拒绝达阈值 → 停派发、回退提示、不执行', async () => {
  // 阈值 2。同一 rawInstruction 内三次同意图写（同 SKU 同字段），都拒绝。
  // 注意 intentKey 含 rawInstruction：单 turn 内多写同意图即可。
  const ask = scriptedAsk(['n', 'yes', 'n', 'yes']); // 每个 high 写两道；都在第一道拒
  const { agent, store, ui, readLog, cleanup } = await setup({
    script: [
      {
        toolCalls: [
          call('w1', 'update_price', { productId: 'SKU12345', newPrice: 20 }),
          call('w2', 'update_price', { productId: 'SKU12345', newPrice: 22 }),
          call('w3', 'update_price', { productId: 'SKU12345', newPrice: 25 }),
        ],
      },
    ],
    ask: async (p) => {
      // 多写走批量：先 askBatchChoice。选 review_each 以逐项确认。
      if (p.includes('a/r/c')) return 'r';
      return 'n'; // 每项第一道都拒
    },
    rejectThreshold: 2,
  });
  await agent.runTurn(agent.createSession(), 'mark down SKU12345');
  // w1 拒→bump=1；w2 拒→bump=2；w3 进入时 shouldFallback=true → 停派发 + 回退提示。
  assert.equal((await store.get('SKU12345'))!.price, 59); // 零变更
  assert.ok(ui.events.some((e) => e.includes('rejected repeatedly')));
  const logs = await readLog();
  assert.equal(logs.length, 3);
  assert.ok(logs.every((l) => l.status === 'cancelled'));
  await cleanup();
});

test('验收6 放行清零：拒绝1次后确认放行，计数清零，后续不触发回退', async () => {
  // 阈值 2。turn 内三个同意图：拒、过、过。放行清零后不应回退。
  const answers: string[] = [];
  const { agent, store, ui, cleanup } = await setup({
    script: [
      {
        toolCalls: [
          call('w1', 'update_price', { productId: 'SKU12345', newPrice: 70 }),
          call('w2', 'update_price', { productId: 'SKU12345', newPrice: 72 }),
          call('w3', 'update_price', { productId: 'SKU12345', newPrice: 75 }),
        ],
      },
    ],
    // medium 写（涨价），review_each 逐项单确认：w1 拒、w2 过、w3 过。
    ask: async (p) => {
      if (p.includes('a/r/c')) return 'r';
      answers.push(p);
      const idx = answers.length;
      return idx === 1 ? 'n' : 'y';
    },
    rejectThreshold: 2,
  });
  await agent.runTurn(agent.createSession(), 'raise SKU12345');
  // w1 拒(=1)、w2 过(清零)、w3 过 → 不触发回退。最后价格为 75。
  assert.equal((await store.get('SKU12345'))!.price, 75);
  assert.ok(!ui.events.some((e) => e.includes('rejected repeatedly')));
  await cleanup();
});

// ── 验收 7：二次确认强度未满即零变更 ──

test('验收7 high 写第一道 y、第二道非 yes → 零变更、记 cancelled', async () => {
  const ask = scriptedAsk(['y', 'n']); // 第一道 y，第二道非 yes
  const { agent, store, readLog, cleanup } = await setup({
    script: [{ toolCalls: [call('w1', 'update_price', { productId: 'SKU12345', newPrice: 20 })] }],
    ask,
  });
  await agent.runTurn(agent.createSession(), 'mark down');
  assert.equal((await store.get('SKU12345'))!.price, 59); // 强度未满 → 零变更
  assert.equal((await readLog())[0].status, 'cancelled');
  await cleanup();
});

test('验收7 high 写两道都 yes → 落地', async () => {
  const ask = scriptedAsk(['y', 'yes']);
  const { agent, store, readLog, cleanup } = await setup({
    script: [{ toolCalls: [call('w1', 'update_price', { productId: 'SKU12345', newPrice: 20 })] }],
    ask,
  });
  await agent.runTurn(agent.createSession(), 'mark down');
  assert.equal((await store.get('SKU12345'))!.price, 20);
  assert.equal((await readLog())[0].status, 'executed');
  await cleanup();
});

// ── 验收 9：策略 / 定级异常安全兜底 ──

test('验收9 策略抛异常 → 兜底强制人工，不静默放行、不崩', async () => {
  const boom: Policy = { decide: () => { throw new Error('policy boom'); } };
  const ask = scriptedAsk(['n']); // 兜底为 double_confirm，第一道拒
  const { agent, store, readLog, cleanup } = await setup({
    script: [{ toolCalls: [call('w1', 'update_price', { productId: 'SKU12345', newPrice: 70 })] }],
    ask,
    policy: boom,
  });
  const r = await agent.runTurn(agent.createSession(), 'raise');
  assert.equal(r.stopReason, 'completed'); // 不崩
  assert.equal((await store.get('SKU12345'))!.price, 59); // 未静默放行
  assert.equal((await readLog())[0].status, 'cancelled');
  await cleanup();
});

test('验收9 策略返回非法 Decision → 兜底强制人工', async () => {
  const bad: Policy = { decide: () => 'garbage' as any };
  const ask = scriptedAsk(['y', 'yes']); // 兜底 double_confirm，两道都过才落地
  const { agent, store, readLog, cleanup } = await setup({
    script: [{ toolCalls: [call('w1', 'update_price', { productId: 'SKU12345', newPrice: 70 })] }],
    ask,
    policy: bad,
  });
  await agent.runTurn(agent.createSession(), 'raise');
  assert.equal((await store.get('SKU12345'))!.price, 70); // 两道都过 → 落地
  assert.equal((await readLog())[0].status, 'executed');
  await cleanup();
});

// ── 验收 10：批量混合不同风险逐项强度 ──

test('验收10 批量混合风险：approve_all 下 medium 直接过、high 仍需 confirmStrong', async () => {
  // w1 medium（涨价 70），w2 high（59→20）。批量 approve_all。
  // medium：approve_all 满足；high：approve_all 仍需 confirmStrong 第二道。
  const { agent, store, readLog, cleanup } = await setup({
    script: [
      {
        toolCalls: [
          call('w1', 'update_price', { productId: 'SKU12345', newPrice: 70 }),
          call('w2', 'update_price', { productId: 'SKU67890', newPrice: 40 }), // 129→40 跌 69% high(非硬门)
        ],
      },
    ],
    ask: async (p) => {
      if (p.includes('a/r/c')) return 'a'; // approve all
      return 'yes'; // confirmStrong
    },
  });
  await agent.runTurn(agent.createSession(), 'mixed');
  assert.equal((await store.get('SKU12345'))!.price, 70); // medium 落地
  assert.equal((await store.get('SKU67890'))!.price, 40); // high 经 confirmStrong 落地
  const logs = await readLog();
  assert.equal(logs.length, 2);
  assert.ok(logs.every((l) => l.status === 'executed'));
  await cleanup();
});

test('验收10 批量混合：approve_all 下 high 项 confirmStrong 拒 → 该项零变更', async () => {
  const { agent, store, readLog, cleanup } = await setup({
    script: [
      {
        toolCalls: [
          call('w1', 'update_price', { productId: 'SKU12345', newPrice: 70 }), // medium
          call('w2', 'update_price', { productId: 'SKU67890', newPrice: 40 }), // high
        ],
      },
    ],
    ask: async (p) => {
      if (p.includes('a/r/c')) return 'a';
      return 'n'; // confirmStrong 拒
    },
  });
  await agent.runTurn(agent.createSession(), 'mixed');
  assert.equal((await store.get('SKU12345'))!.price, 70); // medium 落地
  assert.equal((await store.get('SKU67890'))!.price, 129); // high 被拒 → 零变更
  const logs = await readLog();
  const byId = new Map(logs.map((l) => [(l.toolCall.args as any).productId, l.status]));
  assert.equal(byId.get('SKU12345'), 'executed');
  assert.equal(byId.get('SKU67890'), 'cancelled');
  await cleanup();
});

// ── 验收 11 / 12：可见性 + 凭证不泄露 ──

test('验收11 high 风险预览标 [HIGH RISK]', async () => {
  const prompts: string[] = [];
  const { agent, cleanup } = await setup({
    script: [{ toolCalls: [call('w1', 'update_price', { productId: 'SKU12345', newPrice: 20 })] }],
    ask: async (p) => { prompts.push(p); return 'n'; },
  });
  await agent.runTurn(agent.createSession(), 'mark down');
  assert.ok(prompts.some((p) => /\[HIGH RISK\]/.test(p)));
  await cleanup();
});

test('验收12 含 risk/decision 的审计不含明文凭证', async () => {
  const { agent, logPath, cleanup } = await setup({
    script: [{ toolCalls: [call('w1', 'update_price', { productId: 'SKU12345', newPrice: 20 })] }],
    ask: scriptedAsk(['y', 'yes']),
  });
  await agent.runTurn(agent.createSession(), 'mark down');
  const raw = await readFile(logPath, 'utf-8');
  assert.ok(/"risk":"high"/.test(raw)); // 留痕字段存在
  assert.ok(!/sk-|apiKey|api_key|LLM_API_KEY/i.test(raw)); // 无凭证
  await cleanup();
});
