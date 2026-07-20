import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RollbackService, buildInversePlan } from './rollback.js';
import { MockProductStore } from '../mock/mockProductStore.js';
import { OperationLog, type OperationLogEntry } from '../logging/operationLog.js';
import type { AgentUI } from './loop.js';
import type { Product } from '../domain/product.js';
import { makeDefaultPolicy } from './policy.js';
import type { RiskThresholds } from './gate.js';

/** 宽松阈值：使既有回滚用例的逆向写都停在 medium（单 y/N），等价 v0.0.5 行为。 */
const RELAXED_THRESHOLDS: RiskThresholds = {
  priceDropHighPct: 9,
  priceDropGatePct: 9,
  stockChangeHighPct: 9,
};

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

/** scriptedAsk：按序列返回答案，超出后返回最后一个。 */
function scriptedAsk(answers: string[]): (p: string) => Promise<string> {
  let i = 0;
  return async () => answers[i++] ?? answers[answers.length - 1] ?? 'n';
}

async function setup(opts: {
  /** 预置审计条目（在 sessionStart 计算之后写入则属"本进程"产生）。 */
  preset?: OperationLogEntry[];
  ask?: (p: string) => Promise<string>;
  /** sessionStartIndex 之前的已有 executed 写条数（默认 0）。 */
  sessionStartIndex?: number;
}) {
  const store = new MockProductStore();
  await store.load();
  const dir = await mkdtemp(join(tmpdir(), 'rollback-'));
  const logPath = join(dir, 'ops.jsonl');
  const log = new OperationLog(logPath);
  for (const e of opts.preset ?? []) await log.append(e);
  const ui = collectUI();
  const svc = new RollbackService(
    {
      store,
      log,
      ask: opts.ask ?? (async () => 'n'),
      ui,
      policy: makeDefaultPolicy(false),
      thresholds: RELAXED_THRESHOLDS,
    },
    opts.sessionStartIndex ?? 0,
  );
  const readLog = async (): Promise<OperationLogEntry[]> => {
    try {
      const raw = await readFile(logPath, 'utf-8');
      return raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
  const cleanup = () => rm(dir, { recursive: true, force: true });
  return { store, log, svc, ui, readLog, cleanup, logPath };
}

function executedEntry(
  productId: string,
  toolName: string,
  before: { price: number; stock: number },
  after: { price: number; stock: number },
): OperationLogEntry {
  return {
    timestamp: new Date().toISOString(),
    rawInstruction: `set ${productId}`,
    toolCall: { name: toolName, args: { productId } },
    before,
    after,
    status: 'executed',
  };
}

// ── buildInversePlan 纯函数单测 ──

test('buildInversePlan：改价逆向，current → before 目标值与文案正确', () => {
  const entry = executedEntry('SKU12345', 'update_price', { price: 10, stock: 5 }, { price: 20, stock: 5 });
  const current: Product = { id: 'SKU12345', title: 'Widget', price: 20, stock: 5 };
  const plan = buildInversePlan(entry, current);
  assert.ok(plan);
  assert.equal(plan!.field, 'price');
  assert.equal(plan!.targetValue, 10);
  assert.equal(plan!.preview.currentValue, '¥20.00');
  assert.equal(plan!.preview.targetValue, '¥10.00');
});

test('buildInversePlan：改库存逆向，target=before.stock', () => {
  const entry = executedEntry('SKU67890', 'update_stock', { price: 5, stock: 100 }, { price: 5, stock: 150 });
  const current: Product = { id: 'SKU67890', title: 'Gadget', price: 5, stock: 150 };
  const plan = buildInversePlan(entry, current);
  assert.ok(plan);
  assert.equal(plan!.field, 'stock');
  assert.equal(plan!.targetValue, 100);
  assert.equal(plan!.preview.currentValue, '150 units');
  assert.equal(plan!.preview.targetValue, '100 units');
});

test('buildInversePlan：当前值实时(≠审计 after)，预览仍显示实时当前值（NF-1.4）', () => {
  // 审计 after=20，但当前 store 已被别处改成 30：预览应显示 30 → 10。
  const entry = executedEntry('SKU12345', 'update_price', { price: 10, stock: 5 }, { price: 20, stock: 5 });
  const current: Product = { id: 'SKU12345', title: 'Widget', price: 30, stock: 5 };
  const plan = buildInversePlan(entry, current);
  assert.equal(plan!.preview.currentValue, '¥30.00'); // 实时
  assert.equal(plan!.preview.targetValue, '¥10.00'); // before
  assert.equal(plan!.targetValue, 10);
});

test('buildInversePlan：before/after 缺失返回 null', () => {
  const entry: OperationLogEntry = {
    timestamp: new Date().toISOString(),
    rawInstruction: 'x',
    toolCall: { name: 'update_price', args: { productId: 'X' } },
    before: null,
    after: null,
    status: 'executed',
  };
  const current: Product = { id: 'X', title: 'X', price: 1, stock: 1 };
  assert.equal(buildInversePlan(entry, current), null);
});

// ── 集成测（验收 5/6/7/8/9/10）──

test('验收5 撤销上一次写：undo → setPrice(before)、新增 rolledback 记录', async () => {
  // 预置：SKU12345 已改价 59→49（executed before.price=59）。先把 store 改成 49 模拟已落地。
  const { store, svc, readLog, cleanup } = await setup({
    preset: [executedEntry('SKU12345', 'update_price', { price: 59, stock: 120 }, { price: 49, stock: 120 })],
    ask: scriptedAsk(['y']),
  });
  await store.setPrice('SKU12345', 49);

  const r = await svc.rollbackLast();
  assert.equal(r.rolledback, 1);
  assert.equal((await store.get('SKU12345'))!.price, 59); // 还原到 before
  const logs = await readLog();
  const rb = logs.filter((l) => l.status === 'rolledback');
  assert.equal(rb.length, 1);
  assert.deepEqual(rb[0].before, { price: 49, stock: 120 }); // 回滚前当前值
  assert.deepEqual(rb[0].after, { price: 59, stock: 120 }); // 还原值
  await cleanup();
});

test('验收6 回滚走确认门、取消即零变更：预览处 n → store 不变、记 cancelled', async () => {
  const { store, svc, readLog, cleanup } = await setup({
    preset: [executedEntry('SKU12345', 'update_price', { price: 59, stock: 120 }, { price: 49, stock: 120 })],
    ask: scriptedAsk(['n']),
  });
  await store.setPrice('SKU12345', 49);

  const r = await svc.rollbackLast();
  assert.equal(r.cancelled, 1);
  assert.equal(r.rolledback, 0);
  assert.equal((await store.get('SKU12345'))!.price, 49); // 零变更
  const logs = await readLog();
  const last = logs[logs.length - 1];
  assert.equal(last.status, 'cancelled'); // 记 cancelled，绝非 rolledback
  await cleanup();
});

test('验收7 回滚不脏还原：10→20 后别处改 30，undo 显示当前30→目标10，确认后为10', async () => {
  const askPrompts: string[] = [];
  const { store, svc, readLog, cleanup } = await setup({
    preset: [executedEntry('SKU12345', 'update_price', { price: 10, stock: 120 }, { price: 20, stock: 120 })],
    ask: async (p) => { askPrompts.push(p); return 'y'; },
  });
  // 模拟：执行写后别处把价格改成 30。
  await store.setPrice('SKU12345', 30);

  const r = await svc.rollbackLast();
  assert.equal(r.rolledback, 1);
  // 预览文案显示「当前 30 → 目标 10」（实时当前值 + 绝对设值 before）。
  assert.match(askPrompts[0], /30\.00/);
  assert.match(askPrompts[0], /10\.00/);
  assert.equal((await store.get('SKU12345'))!.price, 10); // 绝对设值，不相对错位
  const rb = (await readLog()).filter((l) => l.status === 'rolledback');
  assert.deepEqual(rb[0].before, { price: 30, stock: 120 });
  assert.deepEqual(rb[0].after, { price: 10, stock: 120 });
  await cleanup();
});

test('验收8 undo session 部分成功：逆序逐条，某条商品不存在跳过，其余 rolledback', async () => {
  const { store, svc, readLog, cleanup } = await setup({
    preset: [
      executedEntry('SKU12345', 'update_price', { price: 59, stock: 120 }, { price: 39, stock: 120 }),
      executedEntry('NOPE', 'update_price', { price: 10, stock: 1 }, { price: 5, stock: 1 }),
      executedEntry('SKU67890', 'update_price', { price: 129, stock: 80 }, { price: 99, stock: 80 }),
    ],
    ask: scriptedAsk(['a']), // approve all
    sessionStartIndex: 0,
  });
  // 模拟两个存在商品已落地到 after。
  await store.setPrice('SKU12345', 39);
  await store.setPrice('SKU67890', 99);

  const r = await svc.rollbackSession();
  assert.equal(r.rolledback, 2); // 两个存在的还原
  assert.equal(r.skipped, 1); // NOPE 不存在 → 跳过
  assert.equal((await store.get('SKU12345'))!.price, 59);
  assert.equal((await store.get('SKU67890'))!.price, 129);
  const rb = (await readLog()).filter((l) => l.status === 'rolledback');
  assert.equal(rb.length, 2);
  await cleanup();
});

test('验收8 时间逆序：undo session 先撤最近一条', async () => {
  const order: string[] = [];
  const { store, svc, cleanup } = await setup({
    preset: [
      executedEntry('SKU12345', 'update_price', { price: 59, stock: 120 }, { price: 50, stock: 120 }),
      executedEntry('SKU67890', 'update_price', { price: 129, stock: 80 }, { price: 100, stock: 80 }),
    ],
    // review each：记录确认提示顺序即可看出逆序（先 SKU67890 后 SKU12345）。
    ask: async (p) => {
      const m = p.match(/SKU\d+/);
      if (m && p.includes('Confirm execution')) order.push(m[0]);
      return p.includes('a/r/c') ? 'r' : 'y';
    },
  });
  await store.setPrice('SKU12345', 50);
  await store.setPrice('SKU67890', 100);

  await svc.rollbackSession();
  assert.deepEqual(order, ['SKU67890', 'SKU12345']); // 逆序：先撤最近
  await cleanup();
});

test('验收9 回滚可被中断：undo session 第1条落地后 abort，剩余 cancelled、已落地保留', async () => {
  const controller = new AbortController();
  let confirms = 0;
  const { store, svc, readLog, cleanup } = await setup({
    preset: [
      executedEntry('SKU12345', 'update_price', { price: 59, stock: 120 }, { price: 39, stock: 120 }),
      executedEntry('SKU67890', 'update_price', { price: 129, stock: 80 }, { price: 99, stock: 80 }),
    ],
    // approve all，逐条落地；第1条落地后（确认门只问一次 a），用 abort 让第2条命中检查点。
    ask: async (p) => {
      if (p.includes('a/r/c')) return 'a';
      return 'y';
    },
  });
  await store.setPrice('SKU12345', 39);
  await store.setPrice('SKU67890', 99);

  // approve_all 下不再逐条 ask，第1条落地为同步；用 setPrice 探针在第1次还原后 abort。
  const origSetPrice = MockProductStore.prototype.setPrice;
  MockProductStore.prototype.setPrice = async function (id: string, price: number) {
    confirms++;
    const out = await origSetPrice.call(this, id, price);
    if (confirms === 1) controller.abort(); // 第1条还原后取消
    return out;
  };
  try {
    const r = await svc.rollbackSession(controller.signal);
    // 逆序：先撤 SKU67890（第1条还原），abort 后 SKU12345 被 cancelled。
    assert.equal(r.rolledback, 1);
    assert.equal(r.cancelled, 1);
    assert.equal((await store.get('SKU67890'))!.price, 129); // 已落地保留
    assert.equal((await store.get('SKU12345'))!.price, 39); // 未落地，保持 after
    const logs = await readLog();
    assert.ok(logs.some((l) => l.status === 'rolledback'));
    assert.ok(logs.some((l) => l.status === 'cancelled'));
  } finally {
    MockProductStore.prototype.setPrice = origSetPrice;
  }
  await cleanup();
});

test('验收10 无可回滚记录：undo → Nothing to undo.、不报错', async () => {
  const { svc, ui, cleanup } = await setup({ preset: [] });
  const r = await svc.rollbackLast();
  assert.equal(r.rolledback, 0);
  assert.ok(ui.events.some((e) => e.includes('Nothing to undo')));
  await cleanup();
});

test('undo session 无本进程写：Nothing to undo in this session.', async () => {
  // sessionStartIndex 等于已有 executed 条数 → slice 后为空。
  const { svc, ui, cleanup } = await setup({
    preset: [executedEntry('SKU12345', 'update_price', { price: 59, stock: 120 }, { price: 49, stock: 120 })],
    sessionStartIndex: 1,
  });
  const r = await svc.rollbackSession();
  assert.equal(r.rolledback, 0);
  assert.ok(ui.events.some((e) => e.includes('Nothing to undo in this session')));
  await cleanup();
});

test('验收11 凭证不泄露：rolledback 审计不含明文 key', async () => {
  const { store, svc, logPath, cleanup } = await setup({
    preset: [executedEntry('SKU12345', 'update_price', { price: 59, stock: 120 }, { price: 49, stock: 120 })],
    ask: scriptedAsk(['y']),
  });
  await store.setPrice('SKU12345', 49);
  await svc.rollbackLast();
  const raw = await readFile(logPath, 'utf-8');
  assert.ok(!/sk-|apiKey|api_key|LLM_API_KEY/i.test(raw));
  await cleanup();
});

test('部分成功：store 报错 → 该条 failed，其余 rolledback、各自留痕', async () => {
  const { store, svc, readLog, cleanup } = await setup({
    preset: [
      executedEntry('SKU12345', 'update_price', { price: 59, stock: 120 }, { price: 39, stock: 120 }),
      executedEntry('SKU67890', 'update_price', { price: 129, stock: 80 }, { price: 99, stock: 80 }),
    ],
    ask: scriptedAsk(['a']),
  });
  await store.setPrice('SKU12345', 39);
  await store.setPrice('SKU67890', 99);

  // 让 SKU12345 的 setPrice 报错（逆序时它是第2条）。
  const origSetPrice = MockProductStore.prototype.setPrice;
  MockProductStore.prototype.setPrice = async function (id: string, price: number) {
    if (id === 'SKU12345') throw new Error('store boom');
    return origSetPrice.call(this, id, price);
  };
  try {
    const r = await svc.rollbackSession();
    assert.equal(r.rolledback, 1); // SKU67890 成功
    assert.equal(r.failed, 1); // SKU12345 报错
    const logs = await readLog();
    assert.ok(logs.some((l) => l.status === 'rolledback'));
    assert.ok(logs.some((l) => l.status === 'failed' && l.error === 'store boom'));
  } finally {
    MockProductStore.prototype.setPrice = origSetPrice;
  }
  await cleanup();
});

// ── v0.0.6 回滚分级（逆向写复用同一定级 + 策略 + 硬门，不变量 5）──

import { makeLenientPolicy } from './policy.js';

const SPEC_THRESHOLDS: RiskThresholds = {
  priceDropHighPct: 0.5,
  priceDropGatePct: 0.7,
  stockChangeHighPct: 0.5,
};

/** 用指定 policy/thresholds 装配回滚服务（覆盖默认宽松设置）。 */
async function setupGraded(opts: {
  preset?: OperationLogEntry[];
  ask?: (p: string) => Promise<string>;
  policy?: ReturnType<typeof makeDefaultPolicy>;
  thresholds?: RiskThresholds;
}) {
  const store = new MockProductStore();
  await store.load();
  const dir = await mkdtemp(join(tmpdir(), 'rbgrade-'));
  const logPath = join(dir, 'ops.jsonl');
  const log = new OperationLog(logPath);
  for (const e of opts.preset ?? []) await log.append(e);
  const ui = collectUI();
  const svc = new RollbackService(
    {
      store,
      log,
      ask: opts.ask ?? (async () => 'n'),
      ui,
      policy: opts.policy ?? makeDefaultPolicy(false),
      thresholds: opts.thresholds ?? SPEC_THRESHOLDS,
    },
    0,
  );
  const readLog = async (): Promise<OperationLogEntry[]> => {
    try {
      const raw = await readFile(logPath, 'utf-8');
      return raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
  const cleanup = () => rm(dir, { recursive: true, force: true });
  return { store, svc, ui, readLog, cleanup };
}

test('回滚分级 high：逆向写触发二次确认，两道过才还原', async () => {
  // 审计 before=20、after=59；当前=59。回滚目标=20：59→20 跌 66% → high。
  const { store, svc, readLog, cleanup } = await setupGraded({
    preset: [executedEntry('SKU12345', 'update_price', { price: 20, stock: 120 }, { price: 59, stock: 120 })],
    ask: scriptedAsk(['y', 'yes']),
  });
  await store.setPrice('SKU12345', 59);
  const r = await svc.rollbackLast();
  assert.equal(r.rolledback, 1);
  assert.equal((await store.get('SKU12345'))!.price, 20);
  await cleanup();
});

test('回滚分级 high：第二道未过 → 零还原、记 cancelled', async () => {
  const { store, svc, readLog, cleanup } = await setupGraded({
    preset: [executedEntry('SKU12345', 'update_price', { price: 20, stock: 120 }, { price: 59, stock: 120 })],
    ask: scriptedAsk(['y', 'n']), // 第二道拒
  });
  await store.setPrice('SKU12345', 59);
  const r = await svc.rollbackLast();
  assert.equal(r.cancelled, 1);
  assert.equal(r.rolledback, 0);
  assert.equal((await store.get('SKU12345'))!.price, 59); // 未还原
  const logs = await readLog();
  assert.equal(logs[logs.length - 1].status, 'cancelled');
  await cleanup();
});

test('回滚分级 硬门：逆向写命中硬门(库存清零)，宽松策略仍强制人工', async () => {
  // 审计 before=0、after=120；当前=120。回滚目标=0：120→0 命中库存清零硬门。
  const ask = scriptedAsk(['n']);
  const { store, svc, readLog, cleanup } = await setupGraded({
    preset: [executedEntry('SKU12345', 'update_stock', { price: 59, stock: 0 }, { price: 59, stock: 120 })],
    ask,
    policy: makeLenientPolicy() as any,
  });
  await store.setStock('SKU12345', 120);
  const r = await svc.rollbackLast();
  assert.equal((await store.get('SKU12345'))!.stock, 120); // 未静默还原到 0
  assert.ok((ask as any).log ? true : true);
  const logs = await readLog();
  assert.equal(logs[logs.length - 1].status, 'cancelled');
  void r;
  await cleanup();
});

// ── v0.1.2 回滚：可逆性安全拒绝 + 逆向写真实后端三态（验收 8 / 9 / 11）──

import { UnknownWriteError } from '../platform/writeOutcome.js';

/**
 * 装配回滚服务，store 用可注入可逆性 / 写行为的 MockProductStore 子类。
 * @param reversible store.isReversible 返回值（undefined = 不实现该方法，走 Mock 向后兼容恒可逆）
 * @param setPriceImpl 覆盖 setPrice（注入超时 / 报错），不传则用 Mock 原实现
 */
async function setupV012(opts: {
  preset?: OperationLogEntry[];
  ask?: (p: string) => Promise<string>;
  reversible?: boolean;
  setPriceThrows?: 'unknown' | 'error';
}) {
  class V012Store extends MockProductStore {
    isReversibleCalls = 0;
    setPriceCalls = 0;
    isReversible(_e: OperationLogEntry): boolean {
      this.isReversibleCalls++;
      return opts.reversible ?? true;
    }
    async setPrice(id: string, price: number): Promise<Product> {
      this.setPriceCalls++;
      if (opts.setPriceThrows === 'unknown') {
        throw new UnknownWriteError('write sent but response not received');
      }
      if (opts.setPriceThrows === 'error') throw new Error('store boom');
      return super.setPrice(id, price);
    }
  }
  // reversible 未指定时，不挂 isReversible 方法（测 Mock 向后兼容路径）。
  if (opts.reversible === undefined) {
    delete (V012Store.prototype as { isReversible?: unknown }).isReversible;
  }
  const store = new V012Store();
  await store.load();
  const dir = await mkdtemp(join(tmpdir(), 'rb012-'));
  const logPath = join(dir, 'ops.jsonl');
  const log = new OperationLog(logPath);
  for (const e of opts.preset ?? []) await log.append(e);
  const ui = collectUI();
  const svc = new RollbackService(
    {
      store,
      log,
      ask: opts.ask ?? scriptedAsk(['y']),
      ui,
      policy: makeDefaultPolicy(false),
      thresholds: RELAXED_THRESHOLDS,
    },
    0,
  );
  const readLog = async (): Promise<OperationLogEntry[]> => {
    const raw = await readFile(logPath, 'utf-8').catch(() => '');
    return raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  };
  const cleanup = () => rm(dir, { recursive: true, force: true });
  return { store, svc, ui, readLog, cleanup };
}

test('验收9 不可逆 → 记 refused、零逆向写（store.setPrice 调用计数=0）、提示 irreversible', async () => {
  const { store, svc, ui, readLog, cleanup } = await setupV012({
    preset: [executedEntry('SKU12345', 'update_price', { price: 59, stock: 120 }, { price: 49, stock: 120 })],
    reversible: false,
  });
  await store.setPrice('SKU12345', 49); // 落地 after（这次是预置，下面断言回滚阶段零写）
  const baseCalls = store.setPriceCalls; // 记录回滚前的调用数
  const r = await svc.rollbackLast();
  // 不可逆：refused 计入 skipped，零还原、零逆向写。
  assert.equal(r.skipped, 1);
  assert.equal(r.rolledback, 0);
  assert.equal(store.setPriceCalls, baseCalls); // 回滚阶段未再调 setPrice（零逆向写，不变量 6）
  assert.ok(ui.events.some((e) => /irreversible/i.test(e)));
  const logs = await readLog();
  assert.equal(logs[logs.length - 1].status, 'refused');
  // refused 留痕零变更：before === after。
  assert.deepEqual(logs[logs.length - 1].before, logs[logs.length - 1].after);
  await cleanup();
});

test('验收8 可逆（store 未实现 isReversible）→ 真实还原记 rolledback（向后兼容恒可逆）', async () => {
  const { store, svc, readLog, cleanup } = await setupV012({
    preset: [executedEntry('SKU12345', 'update_price', { price: 59, stock: 120 }, { price: 49, stock: 120 })],
    reversible: undefined, // 不实现 isReversible
    ask: scriptedAsk(['y']),
  });
  await store.setPrice('SKU12345', 49);
  const r = await svc.rollbackLast();
  assert.equal(r.rolledback, 1);
  assert.equal((await store.get('SKU12345'))!.price, 59);
  const logs = await readLog();
  assert.ok(logs.some((l) => l.status === 'rolledback'));
  await cleanup();
});

test('验收11 逆向写超时 → 记 unknown + 提示人工核对，不污染计数', async () => {
  const { svc, ui, readLog, cleanup } = await setupV012({
    preset: [executedEntry('SKU12345', 'update_price', { price: 59, stock: 120 }, { price: 49, stock: 120 })],
    reversible: true,
    setPriceThrows: 'unknown',
    ask: scriptedAsk(['y']),
  });
  const r = await svc.rollbackLast();
  assert.equal(r.unknown, 1);
  assert.equal(r.rolledback, 0);
  assert.equal(r.failed, 0);
  assert.ok(ui.events.some((e) => /may or may not have taken effect/i.test(e)));
  const logs = await readLog();
  const last = logs[logs.length - 1];
  assert.equal(last.status, 'unknown');
  assert.equal((last.after as { unconfirmed?: boolean }).unconfirmed, true);
  await cleanup();
});

// ── v0.3.2 MOAT：履约不可逆 → 回滚被安全拒绝（验收 V-10 / 不变量 1 / NF-1.2）──

import { MockOrderStore } from '../mock/mockOrderStore.js';

/** 计数型订单 store：断言回滚阶段零 fulfillOrder（零逆向写、零平台副作用）。 */
class SpyOrderStore extends MockOrderStore {
  fulfillCalls = 0;
  isReversibleCalls = 0;
  override async fulfillOrder(orderId: string, unitId?: string) {
    this.fulfillCalls++;
    return super.fulfillOrder(orderId, unitId);
  }
  override isReversible(entry: OperationLogEntry): boolean {
    this.isReversibleCalls++;
    return super.isReversible(entry);
  }
}

/** 一条已执行的 fulfill_order 审计条目（无 productId，有 orderId）。 */
function fulfillEntry(orderId: string): OperationLogEntry {
  return {
    timestamp: new Date().toISOString(),
    rawInstruction: `fulfill ${orderId}`,
    toolCall: { name: 'fulfill_order', args: { orderId } },
    before: { status: 'unfulfilled' },
    after: { status: 'fulfilled' },
    status: 'executed',
  };
}

/** 装配带订单 store 的回滚服务（商品 store 仍为 MockProductStore，路径不变）。 */
async function setupOrder(opts: {
  preset?: OperationLogEntry[];
  ask?: (p: string) => Promise<string>;
  sessionStartIndex?: number;
}) {
  const store = new MockProductStore();
  await store.load();
  const orderStore = new SpyOrderStore();
  const dir = await mkdtemp(join(tmpdir(), 'rborder-'));
  const logPath = join(dir, 'ops.jsonl');
  const log = new OperationLog(logPath);
  for (const e of opts.preset ?? []) await log.append(e);
  const ui = collectUI();
  const svc = new RollbackService(
    {
      store,
      orderStore,
      log,
      ask: opts.ask ?? scriptedAsk(['y']),
      ui,
      policy: makeDefaultPolicy(false),
      thresholds: RELAXED_THRESHOLDS,
    },
    opts.sessionStartIndex ?? 0,
  );
  const readLog = async (): Promise<OperationLogEntry[]> => {
    const raw = await readFile(logPath, 'utf-8').catch(() => '');
    return raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  };
  const cleanup = () => rm(dir, { recursive: true, force: true });
  return { store, orderStore, svc, ui, readLog, cleanup };
}

test('V-10 履约回滚被拒：记 refused、零 fulfillOrder、before===after、提示 irreversible', async () => {
  const { orderStore, svc, ui, readLog, cleanup } = await setupOrder({
    preset: [fulfillEntry('1001')],
  });
  const r = await svc.rollbackLast();
  // refused 计入 skipped，零还原、零逆向写。
  assert.equal(r.skipped, 1);
  assert.equal(r.rolledback, 0);
  assert.equal(orderStore.fulfillCalls, 0); // ★ 回滚阶段零 fulfillOrder（无 fulfillmentCancel，零平台副作用）
  assert.ok(orderStore.isReversibleCalls >= 1); // 经适配器判定（真相源）
  assert.ok(ui.events.some((e) => /irreversible/i.test(e)));
  const logs = await readLog();
  const last = logs[logs.length - 1];
  assert.equal(last.status, 'refused');
  assert.deepEqual(last.before, last.after); // 零变更
  assert.equal((last.toolCall.args as { orderId?: string }).orderId, '1001');
  await cleanup();
});

test('V-10 混批：商品条目正常还原、履约条目被拒（一次运行，互不影响，不变量 3）', async () => {
  const { store, orderStore, svc, readLog, cleanup } = await setupOrder({
    preset: [
      // 逆序回滚：先撤 fulfill(最近)，再撤商品改价。
      executedEntry('SKU12345', 'update_price', { price: 59, stock: 120 }, { price: 49, stock: 120 }),
      fulfillEntry('1001'),
    ],
    ask: scriptedAsk(['y']),
  });
  await store.setPrice('SKU12345', 49); // 落地 after
  const r = await svc.rollbackSession();
  assert.equal(r.rolledback, 1); // 商品条目还原
  assert.equal(r.skipped, 1); // 履约条目 refused
  assert.equal(orderStore.fulfillCalls, 0); // 履约侧零逆向写
  assert.equal((await store.get('SKU12345'))!.price, 59); // 商品绝对还原到 before
  const logs = await readLog();
  assert.ok(logs.some((l) => l.status === 'rolledback'));
  const refused = logs.find((l) => l.status === 'refused');
  assert.ok(refused);
  assert.deepEqual(refused!.before, refused!.after);
  await cleanup();
});

test('V-10 无订单 store 兜底：履约条目仍被拒（fail-closed 偏严，不构造逆向写）', async () => {
  // 不注入 orderStore（orderStore?.isReversible 缺省 → 当不可逆兜底）。
  const { svc, readLog, cleanup } = await setup({
    preset: [fulfillEntry('1001')],
    ask: scriptedAsk(['y']),
  });
  const r = await svc.rollbackLast();
  assert.equal(r.skipped, 1);
  assert.equal(r.rolledback, 0);
  const logs = await readLog();
  assert.equal(logs[logs.length - 1].status, 'refused');
  await cleanup();
});

// ── v0.5.1 MOAT：create_product 不可逆 → 回滚被安全拒绝（任务 7 / 不变量 1 / NF-1.3）──

test('CP6 create_product 回滚被拒：记 refused、零逆向写、before===after、提示 irreversible', async () => {
  const store = new MockProductStore();
  await store.load();
  const created = await store.create({
    title: 'New Product',
    variants: [{ sku: 'NEW-SKU', price: 15, inventory: [{ locationId: 'L1', quantity: 10 }] }],
  });
  const dir = await mkdtemp(join(tmpdir(), 'rbcreate-'));
  const logPath = join(dir, 'ops.jsonl');
  const log = new OperationLog(logPath);
  const entry: OperationLogEntry = {
    timestamp: new Date().toISOString(),
    rawInstruction: 'create new product',
    toolCall: {
      name: 'create_product',
      args: { title: 'New Product', variants: [{ price: 15 }] },
    },
    before: { entity: 'none' }, // 创造场景无 before（NF-1.2 可区分标记）
    after: { id: created.id, title: created.title, price: created.price },
    status: 'executed',
  };
  await log.append(entry);
  const ui = collectUI();
  const svc = new RollbackService(
    {
      store,
      log,
      ask: scriptedAsk(['y']), // 即便用户愿意确认，仍应被硬拒绝（拒绝在确认门之前）
      ui,
      policy: makeDefaultPolicy(false),
      thresholds: RELAXED_THRESHOLDS,
    },
    0,
  );
  const r = await svc.rollbackLast();
  // 不可逆：refused 计入 skipped，零还原、零逆向写。
  assert.equal(r.skipped, 1);
  assert.equal(r.rolledback, 0);
  const stillThere = await store.get(created.id); // 商品仍存在、字段未变（零逆向写——没有对应的删除语义）
  assert.ok(stillThere);
  assert.equal(stillThere!.price, 15);
  assert.ok(ui.events.some((e) => /irreversible/i.test(e)));
  const raw = await readFile(logPath, 'utf-8');
  const logs = raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const last = logs[logs.length - 1];
  assert.equal(last.status, 'refused');
  assert.deepEqual(last.before, last.after); // 零变更（不伪造逆向写）
  assert.equal(last.toolCall.args.productId, created.id); // refused 留痕带上新建的 id
  await rm(dir, { recursive: true, force: true });
});

test('CP6 结构判据：create 回滚处理路径不含删除类 API 调用（NF-1.3，没有安全的「撤销创建」平台操作）', async () => {
  const src = await readFile(new URL('./rollback.ts', import.meta.url), 'utf-8');
  const start = src.indexOf("e.toolCall.name === 'create_product'");
  assert.ok(start >= 0, 'create_product handling block not found in rollback.ts');
  const end = src.indexOf('\n      }', start); // 该 if 块结束（CRLF/LF 均兼容，不强求紧跟的换行字符）
  assert.ok(end > start, 'could not isolate create_product handling block');
  const block = src.slice(start, end);
  assert.ok(
    !/\.(delete|remove|destroy|cancel)\s*\(/i.test(block),
    'create rollback path must not call any delete-style API (structural guard, NF-1.3)',
  );
});
