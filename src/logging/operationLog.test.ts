import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OperationLog, type OperationStatus } from './operationLog.js';

test('append 写出 JSONL，目录自动创建', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oplog-'));
  const path = join(dir, 'nested', 'ops.jsonl');
  const log = new OperationLog(path);
  await log.append({
    timestamp: new Date().toISOString(),
    rawInstruction: '把 SKU12345 改成 49',
    toolCall: { name: 'update_price', args: { productId: 'SKU12345', newPrice: 49 } },
    before: { price: 59, stock: 120 },
    after: { price: 49, stock: 120 },
    status: 'executed',
  });
  await log.append({
    timestamp: new Date().toISOString(),
    rawInstruction: '取消那个',
    toolCall: { name: 'update_price', args: {} },
    before: { price: 49, stock: 120 },
    after: { price: 49, stock: 120 },
    status: 'cancelled',
  });

  const lines = (await readFile(path, 'utf-8')).trim().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).status, 'executed');
  assert.equal(JSON.parse(lines[1]).status, 'cancelled');
  // 不含凭证
  assert.ok(!/sk-|apiKey|api_key/i.test(await readFile(path, 'utf-8')));
  await rm(dir, { recursive: true, force: true });
});

// ── 读能力 + rolledback 状态 ──

function entry(
  status: OperationStatus,
  productId: string,
  before: unknown,
  after: unknown,
) {
  return {
    timestamp: new Date().toISOString(),
    rawInstruction: `op ${productId}`,
    toolCall: { name: 'update_price', args: { productId } },
    before,
    after,
    status,
  };
}

test('load：逐行 parse、坏行跳过、文件缺失返回 []', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oplog-'));
  const missing = new OperationLog(join(dir, 'none.jsonl'));
  assert.deepEqual(await missing.load(), []); // 文件缺失

  const path = join(dir, 'ops.jsonl');
  const log = new OperationLog(path);
  await log.append(entry('executed', 'SKU1', { price: 10, stock: 1 }, { price: 20, stock: 1 }));
  await log.append(entry('cancelled', 'SKU2', { price: 5, stock: 2 }, { price: 5, stock: 2 }));
  // 手动追加一行坏 JSON + 一行半截，应被跳过。
  const { appendFile } = await import('node:fs/promises');
  await appendFile(path, '{bad json\n', 'utf-8');
  await appendFile(path, '{"partial":', 'utf-8');

  const all = await log.load();
  assert.equal(all.length, 2); // 坏行 / 半截行被跳过
  assert.equal(all[0].status, 'executed');
  assert.equal(all[1].status, 'cancelled');
  await rm(dir, { recursive: true, force: true });
});

test('executedWrites：只筛 executed，混入其它状态不计', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oplog-'));
  const log = new OperationLog(join(dir, 'ops.jsonl'));
  await log.append(entry('executed', 'A', { price: 10, stock: 1 }, { price: 20, stock: 1 }));
  await log.append(entry('cancelled', 'B', { price: 5, stock: 2 }, { price: 5, stock: 2 }));
  await log.append(entry('failed', 'C', null, null));
  await log.append(entry('rolledback', 'D', { price: 30, stock: 3 }, { price: 10, stock: 3 }));
  await log.append(entry('executed', 'E', { price: 7, stock: 5 }, { price: 8, stock: 5 }));

  const ew = await log.executedWrites();
  assert.equal(ew.length, 2);
  assert.deepEqual(
    ew.map((e) => (e.toolCall.args as { productId: string }).productId),
    ['A', 'E'],
  );
  await rm(dir, { recursive: true, force: true });
});

test('lastExecutedWrite：取最近一条 executed；空 / 无 executed 返回 null', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oplog-'));
  const empty = new OperationLog(join(dir, 'empty.jsonl'));
  assert.equal(await empty.lastExecutedWrite(), null);

  const log = new OperationLog(join(dir, 'ops.jsonl'));
  await log.append(entry('cancelled', 'B', { price: 5, stock: 2 }, { price: 5, stock: 2 }));
  assert.equal(await log.lastExecutedWrite(), null); // 有记录但无 executed

  await log.append(entry('executed', 'A', { price: 10, stock: 1 }, { price: 20, stock: 1 }));
  await log.append(entry('executed', 'E', { price: 7, stock: 5 }, { price: 8, stock: 5 }));
  const last = await log.lastExecutedWrite();
  assert.ok(last);
  assert.equal((last!.toolCall.args as { productId: string }).productId, 'E');
  await rm(dir, { recursive: true, force: true });
});

test('legacy JSONL normalizes write records and excludes browser control records', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oplog-'));
  const path = join(dir, 'ops.jsonl');
  const { appendFile } = await import('node:fs/promises');
  await appendFile(path, JSON.stringify(entry('executed', 'OLD', null, null)) + '\n', 'utf-8');
  await appendFile(path, JSON.stringify({ recordType: 'browser_control', timestamp: '2026-01-01T00:00:00.000Z', eventId: 'event-1', sessionId: 'session-1', generation: 1, actor: 'system', event: 'ready' }) + '\n', 'utf-8');
  const log = new OperationLog(path);
  const records = await log.load();
  assert.equal(records.length, 2);
  assert.equal(records[0].recordType, 'write_operation');
  assert.equal(records[1].recordType, 'browser_control');
  assert.equal((await log.executedWrites()).length, 1);
  await rm(dir, { recursive: true, force: true });
});

test('向后兼容：旧记录（无 rolledback 状态）可被读取', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oplog-'));
  const path = join(dir, 'ops.jsonl');
  // 模拟旧版本写出的旧记录（只有 executed / cancelled / failed）。
  const { appendFile } = await import('node:fs/promises');
  await appendFile(
    path,
    JSON.stringify(entry('executed', 'OLD', { price: 1, stock: 1 }, { price: 2, stock: 1 })) + '\n',
    'utf-8',
  );
  const log = new OperationLog(path);
  const ew = await log.executedWrites();
  assert.equal(ew.length, 1);
  assert.equal((ew[0].toolCall.args as { productId: string }).productId, 'OLD');
  await rm(dir, { recursive: true, force: true });
});

// ── 新状态 unknown / refused ──

test('unknown / refused 状态可读写、可往返', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oplog-'));
  const path = join(dir, 'ops.jsonl');
  const log = new OperationLog(path);
  // unknown：真实写未知态，after 标 unconfirmed。
  await log.append({
    timestamp: new Date().toISOString(),
    rawInstruction: 'set SKU1 price 25',
    toolCall: { name: 'update_price', args: { productId: 'SKU1' } },
    before: { price: 30, stock: 5 },
    after: { price: 25, stock: 5, unconfirmed: true },
    status: 'unknown',
    error: 'Write may or may not have taken effect (network/timeout)',
  });
  // refused：不可逆回滚被安全拒绝。
  await log.append({
    timestamp: new Date().toISOString(),
    rawInstruction: 'undo SKU2',
    toolCall: { name: 'update_stock', args: { productId: 'SKU2' } },
    before: null,
    after: null,
    status: 'refused',
  });
  const all = await log.load();
  assert.equal(all.length, 2);
  assert.equal(all[0].status, 'unknown');
  assert.equal((all[0].after as { unconfirmed?: boolean }).unconfirmed, true);
  assert.equal(all[1].status, 'refused');
});

test('executedWrites / lastExecutedWrite 不含 unknown / refused（不进可回滚集）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oplog-'));
  const log = new OperationLog(join(dir, 'ops.jsonl'));
  await log.append(entry('executed', 'A', { price: 10, stock: 1 }, { price: 20, stock: 1 }));
  await log.append(entry('unknown', 'B', { price: 5, stock: 2 }, { price: 6, stock: 2, unconfirmed: true } as unknown));
  await log.append(entry('refused', 'C', null, null));

  const ew = await log.executedWrites();
  assert.equal(ew.length, 1); // 只 A
  assert.equal((ew[0].toolCall.args as { productId: string }).productId, 'A');
  const last = await log.lastExecutedWrite();
  // 最近一条记录是 refused，但 lastExecutedWrite 仍取最近的 executed = A。
  assert.equal((last!.toolCall.args as { productId: string }).productId, 'A');
  await rm(dir, { recursive: true, force: true });
});

// ── 对账条目 reconciled ──

test('reconciled 条目 append + load 据 reconciledOf 计算原 unknown 最终态', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oplog-'));
  const log = new OperationLog(join(dir, 'ops.jsonl'));
  const unknownTs = '2026-06-29T00:00:00.000Z';
  // 原 unknown 写条目。
  await log.append({
    timestamp: unknownTs,
    rawInstruction: 'set A price 19.99',
    toolCall: { name: 'update_price', args: { productId: 'A' } },
    before: { price: 100, stock: 5 },
    after: { price: 19.99, stock: 5, unconfirmed: true },
    status: 'unknown',
  });
  // 对账收敛为 executed → append reconciled 条目（不 in-place 改原条目）。
  await log.append({
    timestamp: '2026-06-29T00:01:00.000Z',
    rawInstruction: '',
    toolCall: { name: 'reconcile', args: { reconciledOf: unknownTs } },
    before: null,
    after: null,
    status: 'reconciled',
    reconciledOf: unknownTs,
    reconciledAt: '2026-06-29T00:01:00.000Z',
    reconciledStatus: 'executed',
  });

  const all = await log.load();
  assert.equal(all.length, 2); // 原 unknown 条目仍在（append-only，不被覆盖）
  assert.equal(all[0].status, 'unknown'); // 原条目字节不变

  // executedWrites 据 reconciledOf 把原 unknown 计入 executed。
  const ew = await log.executedWrites();
  assert.equal(ew.length, 1);
  assert.equal((ew[0].toolCall.args as { productId: string }).productId, 'A');
  assert.equal(ew[0].timestamp, unknownTs); // 计入的是原条目，不是 reconciled 条目
  await rm(dir, { recursive: true, force: true });
});

test('对账收敛为 failed → 原 unknown 不计入 executedWrites', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oplog-'));
  const log = new OperationLog(join(dir, 'ops.jsonl'));
  const unknownTs = '2026-06-29T00:00:00.000Z';
  await log.append({
    timestamp: unknownTs,
    rawInstruction: 'set A price 19.99',
    toolCall: { name: 'update_price', args: { productId: 'A' } },
    before: { price: 100, stock: 5 },
    after: { price: 19.99, stock: 5, unconfirmed: true },
    status: 'unknown',
  });
  await log.append({
    timestamp: '2026-06-29T00:01:00.000Z',
    rawInstruction: '',
    toolCall: { name: 'reconcile', args: { reconciledOf: unknownTs } },
    before: null,
    after: null,
    status: 'reconciled',
    reconciledOf: unknownTs,
    reconciledAt: '2026-06-29T00:01:00.000Z',
    reconciledStatus: 'failed',
  });

  const ew = await log.executedWrites();
  assert.equal(ew.length, 0); // 对账为 failed，原 unknown 不计入
  assert.equal(await log.lastExecutedWrite(), null);
  await rm(dir, { recursive: true, force: true });
});

