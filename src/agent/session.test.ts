import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, rm, mkdtemp, mkdir, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions';
import {
  estimateTokens,
  splitTurns,
  DEFAULT_CHARS_PER_TOKEN,
} from './tokenEstimate.js';
import { Session, dropTrailingIncompleteTurn } from './history.js';
import { JsonlSessionStore } from '../session/jsonlSessionStore.js';
import { Agent, type AgentUI } from './loop.js';
import type { LlmClient, LlmResponse, ChatOptions } from '../llm/client.js';
import type { SessionStore } from '../session/sessionStore.js';
import type { ToolCall } from './types.js';
import { makeDefaultPolicy } from './policy.js';
import { RejectStreak } from './rejectStreak.js';
import type { RiskThresholds } from './gate.js';

const RELAXED_THRESHOLDS: RiskThresholds = {
  priceDropHighPct: 9,
  priceDropGatePct: 9,
  stockChangeHighPct: 9,
};
import { MockProductStore } from '../mock/mockProductStore.js';
import { MockOrderStore } from '../mock/mockOrderStore.js';
import { buildRegistry } from '../tools/index.js';
import { OperationLog, type OperationLogEntry } from '../logging/operationLog.js';

// ── 构造消息的小工具 ───────────────────────────────────────────────

function sys(content: string): ChatCompletionMessageParam {
  return { role: 'system', content };
}
function user(content: string): ChatCompletionMessageParam {
  return { role: 'user', content };
}
function asstText(content: string): ChatCompletionMessageParam {
  return { role: 'assistant', content };
}
function asstToolCall(id: string, name: string, args: unknown): ChatCompletionMessageParam {
  return {
    role: 'assistant',
    content: '',
    tool_calls: [
      { id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
    ],
  };
}
function toolResult(id: string, content: string): ChatCompletionMessageParam {
  return { role: 'tool', tool_call_id: id, content };
}

/** 一个完整回合：user + assistant(tool_calls) + tool 结果 + assistant 文字收尾。 */
function toolTurn(n: number, chars = 0): ChatCompletionMessageParam[] {
  const pad = 'x'.repeat(chars);
  return [
    user(`turn ${n} please ${pad}`),
    asstToolCall(`c${n}`, 'query_product', { productId: `SKU${n}` }),
    toolResult(`c${n}`, `{"id":"SKU${n}","price":1} ${pad}`),
    asstText(`done turn ${n}`),
  ];
}

// ── 1) token 估算 + 回合切分（纯函数）────────────────────────────

test('estimateTokens：字符折算 × 4/3 余量，空序列为 0', () => {
  assert.equal(estimateTokens([]), 0);
  // 12 字符 / 4 = 3，× 4/3 = 4。
  const t = estimateTokens([user('123456789012')]);
  assert.equal(t, Math.ceil((12 / DEFAULT_CHARS_PER_TOKEN) * (4 / 3)));
  assert.ok(t > 0);
});

test('estimateTokens：tool_calls 参数计入字符量（否则会低估）', () => {
  const withCall = estimateTokens([
    asstToolCall('c1', 'update_price', { productId: 'SKU12345', newPrice: 49 }),
  ]);
  const bareAsst = estimateTokens([asstText('')]);
  assert.ok(withCall > bareAsst);
});

test('estimateTokens：charsPerToken 越大估得越少', () => {
  const msgs = [user('a'.repeat(400))];
  const small = estimateTokens(msgs, { charsPerToken: 2 });
  const big = estimateTokens(msgs, { charsPerToken: 8 });
  assert.ok(small > big);
});

test('splitTurns：按 user 起点切完整回合，system 不计入', () => {
  const full = [sys('S'), ...toolTurn(1), ...toolTurn(2)];
  const turns = splitTurns(full);
  assert.equal(turns.length, 2);
  assert.equal(turns[0][0].role, 'user'); // 回合首条是 user
  // 每个回合内含 assistant tool_calls + 其结果（成对）。
  assert.ok(turns[0].some((m) => m.role === 'tool'));
  assert.ok(turns[1].some((m) => m.role === 'tool'));
});

test('splitTurns：仅 system 时无回合；首个 user 前的孤儿消息被忽略', () => {
  assert.deepEqual(splitTurns([sys('S')]), []);
  // 异常历史：user 之前出现 assistant/tool（不成对孤儿）→ 被丢弃。
  const turns = splitTurns([sys('S'), toolResult('orphan', 'x'), user('hi'), asstText('ok')]);
  assert.equal(turns.length, 1);
  assert.equal(turns[0][0].role, 'user');
});

// ── 2) viewForLlm 裁剪（不变量 1 / 2，NF-1.2）─────────────────────

const VIEW_OPTS = { minKeepTurns: 2, charsPerToken: DEFAULT_CHARS_PER_TOKEN };

test('viewForLlm：预算充足时原样返回、trimmed=false、不 mutate full', () => {
  const s = Session.create('SYS');
  s.addUser('hi');
  s.addAssistant(asstText('hello'));
  const before = s.snapshot();
  const { view, trimmed } = s.viewForLlm({ budget: 1_000_000, ...VIEW_OPTS });
  assert.equal(trimmed, false);
  // full 未被改动。
  assert.deepEqual(s.snapshot(), before);
  assert.equal(view[0].role, 'system');
});

test('viewForLlm：超预算保 system + 最近完整回合、丢最早，trimmed=true', () => {
  const s = Session.restore('SYS', [
    sys('SYS'),
    ...toolTurn(1, 2000),
    ...toolTurn(2, 2000),
    ...toolTurn(3, 2000),
  ]);
  const fullLen = s.snapshot().length;
  // 预算只够装下约 1 个回合。
  const { view, trimmed } = s.viewForLlm({ budget: 1200, ...VIEW_OPTS });
  assert.equal(trimmed, true);
  assert.equal(view[0].role, 'system'); // 永留 system（验收 2）
  // full 不被裁剪改动（不变量 1，NF-1.1）。
  assert.equal(s.snapshot().length, fullLen);
  // 保留的是最近回合：视图含 turn 3，不含 turn 1。
  const text = JSON.stringify(view);
  assert.match(text, /turn 3/);
  assert.doesNotMatch(text, /turn 1 please/);
});

test('viewForLlm：裁剪后每个 tool_call 在视图中成对（核心 NF-1.2）', () => {
  const s = Session.restore('SYS', [
    sys('SYS'),
    ...toolTurn(1, 3000),
    ...toolTurn(2, 3000),
    ...toolTurn(3, 3000),
    ...toolTurn(4, 3000),
  ]);
  const { view } = s.viewForLlm({ budget: 1500, ...VIEW_OPTS });
  assertPairing(view);
});

test('viewForLlm：minKeepTurns 兜底——单回合超预算仍保最近 N 回合，不发空', () => {
  const s = Session.restore('SYS', [
    sys('SYS'),
    ...toolTurn(1, 50000), // 每个回合都远超预算
    ...toolTurn(2, 50000),
    ...toolTurn(3, 50000),
  ]);
  const { view, trimmed } = s.viewForLlm({ budget: 10, minKeepTurns: 2, charsPerToken: 4 });
  assert.equal(trimmed, true);
  // 至少保留 system + 最近 2 个回合（避免发空，NF-2.1）。
  const turns = splitTurns(view);
  assert.equal(turns.length, 2);
  assertPairing(view);
});

/** 断言一段消息序列里每个 assistant 的 tool_call 都有成对的 tool 结果，反之亦然。 */
function assertPairing(view: ChatCompletionMessageParam[]): void {
  const needIds = new Set<string>();
  const haveIds = new Set<string>();
  for (const m of view) {
    if (m.role === 'assistant' && 'tool_calls' in m && m.tool_calls) {
      for (const tc of m.tool_calls) needIds.add(tc.id);
    }
    if (m.role === 'tool' && 'tool_call_id' in m) haveIds.add(m.tool_call_id);
  }
  for (const id of needIds) assert.ok(haveIds.has(id), `tool_call ${id} 缺对应结果`);
  for (const id of haveIds) assert.ok(needIds.has(id), `tool 结果 ${id} 缺对应调用`);
}

// ── 3) 会话对象升级：契约 / 恢复 ──────────────────────────────────

test('Session.restore：以当前 systemPrompt 为准替换旧 system', () => {
  const s = Session.restore('NEW_SYS', [sys('OLD_SYS'), ...toolTurn(1)]);
  const snap = s.snapshot();
  assert.equal(snap[0].role, 'system');
  assert.equal(snap[0].content, 'NEW_SYS'); // 旧 system 被替换
  assert.equal(s.turnCount(), 1);
});

test('Session.pendingAppend：只返回未落盘的增量，恢复历史视为已落盘', () => {
  const s = Session.restore('SYS', [sys('SYS'), ...toolTurn(1)]);
  // 恢复进来的不再重复落盘。
  assert.deepEqual(s.pendingAppend(), []);
  s.addUser('new');
  s.addAssistant(asstText('reply'));
  const pending = s.pendingAppend();
  assert.equal(pending.length, 2);
  // 取过之后游标前移，再取为空。
  assert.deepEqual(s.pendingAppend(), []);
});

// ── 4) dropTrailingIncompleteTurn（协议安全 NF-2.2）───────────────

test('dropTrailingIncompleteTurn：成对回合完整保留', () => {
  const msgs = [sys('S'), ...toolTurn(1), ...toolTurn(2)];
  const out = dropTrailingIncompleteTurn(msgs);
  assert.deepEqual(out, msgs);
});

test('dropTrailingIncompleteTurn：尾部 assistant 有 tool_calls 缺结果 → 整回合丢', () => {
  const msgs = [
    sys('S'),
    ...toolTurn(1),
    user('turn 2'),
    asstToolCall('c2', 'query_product', { productId: 'SKU2' }), // 缺 c2 的 tool 结果
  ];
  const out = dropTrailingIncompleteTurn(msgs);
  assert.equal(splitTurns(out).length, 1); // 只剩完整的 turn 1
  assertPairing(out);
});

test('dropTrailingIncompleteTurn：多个尾部不成对回合连续丢', () => {
  const msgs = [
    sys('S'),
    ...toolTurn(1),
    user('t2'),
    asstToolCall('c2', 'query_product', { productId: 'S2' }),
    user('t3'),
    asstToolCall('c3', 'query_product', { productId: 'S3' }),
  ];
  const out = dropTrailingIncompleteTurn(msgs);
  assert.equal(splitTurns(out).length, 1);
});

// ── 5) JsonlSessionStore（存储单测）──────────────────────────────

async function tempStore(): Promise<{ store: JsonlSessionStore; dir: string; file: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'session-'));
  const file = join(dir, 'last.jsonl');
  return { store: new JsonlSessionStore(file), dir, file };
}

test('JsonlSessionStore：append 逐行可读、load 往返一致', async () => {
  const { store, dir } = await tempStore();
  const msgs = [sys('S'), ...toolTurn(1)];
  await store.append(msgs);
  const loaded = await store.load();
  assert.deepEqual(loaded, msgs);
  await rm(dir, { recursive: true, force: true });
});

test('JsonlSessionStore：缺失文件 → load 返回 null、exists=false', async () => {
  const { store, dir } = await tempStore();
  assert.equal(await store.exists(), false);
  assert.equal(await store.load(), null);
  await rm(dir, { recursive: true, force: true });
});

test('JsonlSessionStore：空文件 / 全损坏 → null（验收 6）', async () => {
  const { store, dir, file } = await tempStore();
  await mkdir(dir, { recursive: true });
  await writeFile(file, '\n\n', 'utf-8'); // 空白
  assert.equal(await store.load(), null);
  await writeFile(file, '{bad json\n{also bad\n', 'utf-8'); // 全损坏
  assert.equal(await store.load(), null);
  await rm(dir, { recursive: true, force: true });
});

test('JsonlSessionStore：坏行 / 半截尾行跳过，其余正常恢复（验收 6）', async () => {
  const { store, dir, file } = await tempStore();
  await mkdir(dir, { recursive: true });
  const good = [sys('S'), ...toolTurn(1)];
  const lines =
    good.map((m) => JSON.stringify(m)).join('\n') +
    '\n{bad line not json\n' + // 坏行
    JSON.stringify(user('t2')) +
    '\n' +
    '{"role":"assistant","content":"hal'; // 半截尾行（无换行）
  await writeFile(file, lines, 'utf-8');
  const loaded = await store.load();
  assert.ok(loaded);
  // 坏行被跳过；尾部不成对的 t2（只有 user，无 assistant/tool）作为完整回合保留是允许的，
  // 关键是不崩、配对完整。
  assertPairing(loaded!);
  await rm(dir, { recursive: true, force: true });
});

test('JsonlSessionStore：archive 重命名带时间戳，原文件不再存在', async () => {
  const { store, dir, file } = await tempStore();
  await store.append([sys('S'), ...toolTurn(1)]);
  await store.archive();
  assert.equal(await store.exists(), false); // 原 last.jsonl 已被移走
  const files = await readdir(dir);
  assert.ok(files.some((f) => f !== 'last.jsonl' && f.endsWith('.jsonl')));
  await rm(dir, { recursive: true, force: true });
});

// ── 6) 集成测：循环 + 裁剪 + 持久化 + 门控（验收 1/3/4/5/7/8）──────

/** 打桩 LLM：记录最后一次收到的 view（供裁剪断言），按脚本逐轮返回。 */
class ViewCapturingLlm implements LlmClient {
  lastView: ChatCompletionMessageParam[] = [];
  views: ChatCompletionMessageParam[][] = [];
  private i = 0;
  constructor(private readonly script: Array<{ text?: string; toolCalls?: ToolCall[] }>) {}
  async chat(
    messages: ChatCompletionMessageParam[],
    _tools: ChatCompletionTool[],
    _opts?: ChatOptions,
  ): Promise<LlmResponse> {
    this.lastView = messages;
    this.views.push(messages);
    const step = this.script[this.i++];
    if (!step) {
      return { text: '(done)', toolCalls: [], raw: { role: 'assistant', content: '' } };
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

function call(id: string, name: string, args: unknown): ToolCall {
  return { id, name, rawArguments: JSON.stringify(args) };
}

interface IntegrationSetup {
  llm: ViewCapturingLlm;
  ask?: () => Promise<string>;
  budget?: number;
  sessionStore?: SessionStore;
  preset?: ChatCompletionMessageParam[];
}

async function setupAgent(opts: IntegrationSetup) {
  const store = new MockProductStore();
  await store.load();
  const dir = await mkdtemp(join(tmpdir(), 'sint-'));
  const logPath = join(dir, 'ops.jsonl');
  const log = new OperationLog(logPath);
  const ui = collectUI();
  const agent = new Agent({
    llm: opts.llm,
    registry: buildRegistry(0.3),
    stores: { product: store, order: new MockOrderStore() },
    log,
    ask: opts.ask ?? (async () => 'n'),
    ui,
    maxRounds: 10,
    sessionStore: opts.sessionStore ?? new (class implements SessionStore {
      async exists() { return false; }
      async load() { return null; }
      async append() {}
      async archive() {}
      async list() { return []; }
      async loadById() { return null; }
      async create() { return { id: 'stub' }; }
    })(),
    budget: opts.budget ?? Number.POSITIVE_INFINITY,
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

test('验收1/2：超预算长历史裁剪后正常完成，CLI 提示已裁剪、视图首条 system', async () => {
  const llm = new ViewCapturingLlm([{ text: 'answer' }]);
  const { agent, ui, cleanup } = await setupAgent({ llm, budget: 1500 });
  // 预置一段超预算长历史。
  const preset = [
    ...toolTurn(1, 3000),
    ...toolTurn(2, 3000),
    ...toolTurn(3, 3000),
  ];
  const session = agent.restoreSession([sys('SYS'), ...preset]);
  const r = await agent.runTurn(session, 'a new question');
  assert.equal(r.stopReason, 'completed'); // 不崩、正常完成（NF-2.1）
  assert.ok(ui.events.some((e) => e.includes('Trimmed early history'))); // 裁剪可见（NF-4.1）
  assert.equal(llm.lastView[0].role, 'system'); // 视图首条仍 system（验收 2）
  await cleanup();
});

test('验收3/4：裁剪视图 tool_call 成对；全量历史 + 审计不被裁剪触碰', async () => {
  const llm = new ViewCapturingLlm([{ text: 'final answer' }]);
  const { agent, readLog, cleanup } = await setupAgent({ llm, budget: 1500 });
  const preset = [
    ...toolTurn(1, 3000),
    ...toolTurn(2, 3000),
    ...toolTurn(3, 3000),
    ...toolTurn(4, 3000),
  ];
  const session = agent.restoreSession([sys('SYS'), ...preset]);
  const fullLenBefore = session.snapshot().length;
  await agent.runTurn(session, 'continue please');

  // 发往 LLM 的视图配对完整（核心 NF-1.2）。
  assertPairing(llm.lastView);
  // 视图确实被裁剪（短于全量）。
  assert.ok(llm.lastView.length < session.snapshot().length);
  // 全量历史仍含被裁回合（不变量 1，NF-1.1）：turn 1 仍在 full。
  assert.match(JSON.stringify(session.snapshot()), /turn 1 please/);
  // 全量历史只增不减（本轮加了 user + assistant）。
  assert.ok(session.snapshot().length > fullLenBefore);
  // 本场景无写操作 → 审计为空，但裁剪不触碰它（独立）。
  assert.equal((await readLog()).length, 0);
  await cleanup();
});

test('验收4：含已执行写的长历史触发裁剪，审计仍含全部写记录', async () => {
  // 第一轮：LLM 发起改价 → 确认 → 执行（写进审计）。其后塞长历史触发裁剪。
  const llm = new ViewCapturingLlm([
    { toolCalls: [call('w1', 'update_price', { productId: 'SKU12345', newPrice: 49 })] },
    { text: 'price updated' },
    { text: 'second answer' },
  ]);
  const { agent, readLog, cleanup } = await setupAgent({
    llm,
    budget: 1500,
    ask: async () => 'y',
  });
  const session = agent.createSession();
  await agent.runTurn(session, 'change SKU12345 to 49'); // 产生一条 executed
  const logsAfterWrite = await readLog();
  assert.equal(logsAfterWrite.length, 1);
  assert.equal(logsAfterWrite[0].status, 'executed');

  // 人为把历史撑大以逼出裁剪，再问一轮。
  for (let i = 0; i < 4; i++) {
    session.addUser('padding '.repeat(500));
    session.addAssistant(asstText('ok '.repeat(500)));
  }
  await agent.runTurn(session, 'one more');
  // 裁剪后审计日志仍恰好那 1 条 executed（裁剪绝不触碰审计，NF-1.1）。
  const logsAfterTrim = await readLog();
  assert.equal(logsAfterTrim.length, 1);
  assert.equal(logsAfterTrim[0].status, 'executed');
  await cleanup();
});

test('验收5：落盘 → 新 Session 恢复，回合数正确、配对完整、可续操作', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sresume-'));
  const file = join(dir, 'last.jsonl');
  const store = new JsonlSessionStore(file);

  // 进程1：一次查询 + 一次改价，每轮落盘。
  const llm1 = new ViewCapturingLlm([
    { toolCalls: [call('r1', 'query_product', { productId: 'SKU12345' })] },
    { text: 'it is 59' },
    { toolCalls: [call('w1', 'update_price', { productId: 'SKU12345', newPrice: 49 })] },
    { text: 'updated to 49' },
  ]);
  const p1 = await setupAgent({ llm: llm1, sessionStore: store, ask: async () => 'y' });
  const s1 = p1.agent.createSession();
  await p1.agent.runTurn(s1, 'look up SKU12345');
  await p1.agent.runTurn(s1, 'change it to 49');
  const turnsBefore = s1.turnCount();

  // 进程2：从盘恢复。
  const restored = await store.load();
  assert.ok(restored);
  assertPairing(restored!);
  const llm2 = new ViewCapturingLlm([{ text: 'resumed answer' }]);
  const p2 = await setupAgent({ llm: llm2, sessionStore: store });
  const s2 = p2.agent.restoreSession(restored!);
  assert.equal(s2.turnCount(), turnsBefore); // 回合数与未中断一致
  const r = await p2.agent.runTurn(s2, 'continue working');
  assert.equal(r.stopReason, 'completed'); // 可续操作

  await p1.cleanup();
  await p2.cleanup();
  await rm(dir, { recursive: true, force: true });
});

test('验收7：早期写回合被裁→LLM 重发同一写→仍走确认门控，取消则零变更', async () => {
  // LLM 在新一轮重新发起对 SKU12345 的改价；ask='n' → 取消。
  const llm = new ViewCapturingLlm([
    { toolCalls: [call('w2', 'update_price', { productId: 'SKU12345', newPrice: 1 })] },
    { text: 'cancelled per gate' },
  ]);
  const { agent, store, readLog, cleanup } = await setupAgent({
    llm,
    budget: 1500,
    ask: async () => 'n', // 取消
  });
  // 预置「早期已改价」回合 + 长 padding，使早期回合被裁出视图。
  const preset = [
    sys('SYS'),
    user('earlier: change SKU12345 to 49'),
    asstToolCall('w1', 'update_price', { productId: 'SKU12345', newPrice: 49 }),
    toolResult('w1', 'Executed: {"id":"SKU12345","price":49}'),
    asstText('done earlier'),
    ...toolTurn(2, 4000),
    ...toolTurn(3, 4000),
  ];
  const session = agent.restoreSession(preset);
  const priceBefore = (await store.get('SKU12345'))!.price; // 59（Mock 初值）
  await agent.runTurn(session, 'set it to 1');
  // 重发的写仍经确认节点：ask='n' → 零变更（不变量 4，NF-1.3）。
  assert.equal((await store.get('SKU12345'))!.price, priceBefore);
  const logs = await readLog();
  assert.ok(logs.some((l) => l.status === 'cancelled'));
  await cleanup();
});

test('验收8：落盘失败安全——onNotice 降级提示、本轮仍完成、Mock 零误改', async () => {
  const failingStore: SessionStore = {
    async exists() { return false; },
    async load() { return null; },
    async append() { throw new Error('disk full'); }, // 注入落盘失败
    async archive() {},
    async list() { return []; },
    async loadById() { return null; },
    async create() { return { id: 'stub' }; },
  };
  const llm = new ViewCapturingLlm([{ text: 'ok' }]);
  const { agent, store, ui, cleanup } = await setupAgent({ llm, sessionStore: failingStore });
  const before = (await store.get('SKU12345'))!.price;
  const r = await agent.runTurn(agent.createSession(), 'just a question');
  assert.equal(r.stopReason, 'completed'); // 落盘失败不影响本轮完成
  assert.ok(ui.events.some((e) => e.includes('Failed to persist session'))); // 降级提示
  assert.equal((await store.get('SKU12345'))!.price, before); // Mock 零误改（NF-1.4）
  await cleanup();
});

test('验收8：会话文件损坏 → load 降级 null，内核可新建继续', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'scorrupt-'));
  const file = join(dir, 'last.jsonl');
  await mkdir(dir, { recursive: true });
  await writeFile(file, '{not valid json at all\n', 'utf-8');
  const store = new JsonlSessionStore(file);
  assert.equal(await store.exists(), true); // 文件存在
  assert.equal(await store.load(), null); // 但损坏 → 安全降级 null（NF-2.2）
  await rm(dir, { recursive: true, force: true });
});

// ── 9) 凭证不泄露（NF-3.1，验收 9）─────────────────────────────────

test('验收9：落盘的会话文件不含明文凭证', async () => {
  const { store, dir, file } = await tempStore();
  // 会话只存对话 / 工具消息，结构上无凭证字段。
  await store.append([sys('SYS'), ...toolTurn(1)]);
  const raw = await readFile(file, 'utf-8');
  assert.doesNotMatch(raw, /sk-[A-Za-z0-9]/); // 无 API Key 形态串
  assert.doesNotMatch(raw, /apiKey|api_key/i);
  await rm(dir, { recursive: true, force: true });
});
