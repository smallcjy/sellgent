import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReconcilingOperationLog } from './reconcileWiring.js';
import { ShopifyAdapter, type ShopifyAdapterOptions } from './adapter.js';
import type { FetchFn } from './graphqlClient.js';
import type { Clock } from './costThrottle.js';
import type { OperationLogEntry } from '../../logging/operationLog.js';

/**
 * unknown 态对账接线测（v0.3.0，§4.4 / 验收 V-13 / V-14 / V-19）。
 * 覆盖：unknown append → 排入适配器待对账队列 → 下次 get 消化 → reconciled 条目落盘；
 * 对账路径写调用计数=0（绝不发写，不变量 1）；非 unknown 条目不触发排队。
 */

const fakeClock: Clock = { now: () => 0, sleep: async () => {} };

function productResponse(price: string, stock: number): string {
  return JSON.stringify({
    data: {
      product: {
        id: 'gid://shopify/Product/1',
        title: 'T',
        variants: {
          nodes: [
            {
              id: 'gid://shopify/ProductVariant/11',
              price,
              inventoryItem: {
                id: 'gid://shopify/InventoryItem/21',
                inventoryLevels: {
                  nodes: [{ location: { id: 'gid://shopify/Location/31' }, quantities: [{ name: 'available', quantity: stock }] }],
                },
              },
            },
          ],
        },
      },
    },
  });
}

function opts(fetchFn: FetchFn, over: Partial<ShopifyAdapterOptions> = {}): ShopifyAdapterOptions {
  return {
    shop: 'demo.myshopify.com',
    accessToken: 'shpat_test',
    apiVersion: '2026-04',
    timeoutMs: 1000,
    writeTimeoutMs: 1000,
    retry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 5 },
    fetchFn,
    rateLimit: { estimatedListPageCost: 50, maxReadConcurrency: 3, maxBackoffMs: 100 },
    pagination: { defaultPageSize: 50 },
    clock: fakeClock,
    ...over,
  };
}

async function readLog(path: string): Promise<OperationLogEntry[]> {
  try {
    const raw = await readFile(path, 'utf-8');
    return raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

test('接线：unknown append → 排队 → 下次 get 命中 after → reconciled(executed) 落盘', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recon-'));
  const path = join(dir, 'ops.jsonl');
  const log = new ReconcilingOperationLog(path);
  // get 返回 after 值（9.99 / 5）→ 收敛 executed。
  let writeCalls = 0;
  const fetchFn = (async (_url: string, init: RequestInit) => {
    if (String(init.body ?? '').match(/Update|Set/)) writeCalls++;
    return { status: 200, text: async () => productResponse('9.99', 5) } as Response;
  }) as unknown as FetchFn;
  const adapter = new ShopifyAdapter(opts(fetchFn, { appendReconcile: (i) => log.appendReconcile(i) }));
  log.attachAdapter(adapter);

  // 模拟内核 loop.performWrite 命中 unknown 时的 append（与真实字段一致）。
  await log.append({
    timestamp: 'ts-unknown',
    rawInstruction: 'set 1 price 9.99',
    toolCall: { name: 'update_price', args: { productId: '1' } },
    before: { price: 100, stock: 5 },
    after: { price: 9.99, stock: 5, unconfirmed: true },
    status: 'unknown',
  });

  await adapter.get('1'); // 消化对账

  const entries = await readLog(path);
  assert.equal(entries.length, 2); // unknown + reconciled
  const reconciled = entries.find((e) => e.status === 'reconciled')!;
  assert.equal(reconciled.reconciledOf, 'ts-unknown');
  assert.equal(reconciled.reconciledStatus, 'executed');
  assert.equal(writeCalls, 0); // ★对账绝不发写（验收 V-19）

  // executedWrites 据 reconciledOf 把原 unknown 计入。
  const ew = await log.executedWrites();
  assert.equal(ew.length, 1);
  assert.equal(ew[0].timestamp, 'ts-unknown');
  await rm(dir, { recursive: true, force: true });
});

test('接线：executed 条目不触发排队（只 unknown 才对账）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recon-'));
  const path = join(dir, 'ops.jsonl');
  const log = new ReconcilingOperationLog(path);
  let getCalls = 0;
  const fetchFn = (async () => { getCalls++; return { status: 200, text: async () => productResponse('9.99', 5) } as Response; }) as unknown as FetchFn;
  const adapter = new ShopifyAdapter(opts(fetchFn, { appendReconcile: (i) => log.appendReconcile(i) }));
  log.attachAdapter(adapter);

  await log.append({
    timestamp: 'ts-exec',
    rawInstruction: 'x',
    toolCall: { name: 'update_price', args: { productId: '1' } },
    before: { price: 100, stock: 5 },
    after: { price: 9.99, stock: 5 },
    status: 'executed',
  });
  await adapter.get('1'); // 无待对账 → 不 append reconciled
  const entries = await readLog(path);
  assert.equal(entries.filter((e) => e.status === 'reconciled').length, 0);
  await rm(dir, { recursive: true, force: true });
});

test('接线：未 attachAdapter（Mock 路径）退化为普通 OperationLog，不报错', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recon-'));
  const path = join(dir, 'ops.jsonl');
  const log = new ReconcilingOperationLog(path); // 不 attachAdapter
  await log.append({
    timestamp: 'ts',
    rawInstruction: 'x',
    toolCall: { name: 'update_price', args: { productId: '1' } },
    before: { price: 1, stock: 1 },
    after: { price: 2, stock: 1, unconfirmed: true },
    status: 'unknown',
  });
  const entries = await readLog(path);
  assert.equal(entries.length, 1); // 仍正常落盘，无排队副作用
  await rm(dir, { recursive: true, force: true });
});

test('接线 bug 修：create 类 unknown（无 productId / 无 price·stock 快照）→ 不静默丢弃，补 reconciledStatus:unknown 留痕，零写', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recon-'));
  const path = join(dir, 'ops.jsonl');
  const log = new ReconcilingOperationLog(path);
  let writeCalls = 0;
  let getCalls = 0;
  const fetchFn = (async (_url: string, init: RequestInit) => {
    const body = String(init.body ?? '');
    if (body.match(/Update|Set|productSet/)) writeCalls++;
    else getCalls++;
    return { status: 200, text: async () => productResponse('9.99', 5) } as Response;
  }) as unknown as FetchFn;
  const adapter = new ShopifyAdapter(opts(fetchFn, { appendReconcile: (i) => log.appendReconcile(i) }));
  log.attachAdapter(adapter);

  // 模拟内核 loop.performWrite 命中 create unknown 时的 append：args 是 ProductDraft（无 productId），
  // 写前快照是 create 的 {entity:'none'} 哨兵（非 price/stock），after 是 pending-create 标记。
  await log.append({
    timestamp: 'ts-create-unknown',
    rawInstruction: 'create a new product',
    toolCall: { name: 'create_product', args: { title: 'New', variants: [{ price: 15 }] } },
    before: { entity: 'none' },
    after: { entity: 'pending-create', unconfirmed: true },
    status: 'unknown',
  });

  const entries = await readLog(path);
  assert.equal(entries.length, 2); // 原 unknown + 补的 reconciled 留痕（绝不静默丢弃）
  const reconciled = entries.find((e) => e.status === 'reconciled')!;
  assert.ok(reconciled, 'create unknown 必须补一条 reconciled 留痕');
  assert.equal(reconciled.reconciledOf, 'ts-create-unknown');
  assert.equal(reconciled.reconciledStatus, 'unknown'); // 已识别、结论仍未知、需人工核对
  assert.equal(writeCalls, 0); // ★对账绝不发写（不变量 1）
  assert.equal(getCalls, 0); // 无对账锚点：不回读、不入队列，直接补留痕

  // executedWrites：create unknown 被对账为 unknown → 不计入可回滚集（不会被误 undo）。
  const ew = await log.executedWrites();
  assert.equal(ew.length, 0);
  await rm(dir, { recursive: true, force: true });
});
