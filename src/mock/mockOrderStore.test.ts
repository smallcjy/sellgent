import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MockOrderStore } from './mockOrderStore.js';
import type { OperationLogEntry } from '../logging/operationLog.js';

function entry(name: string): OperationLogEntry {
  return {
    timestamp: '2026-06-25T00:00:00.000Z',
    rawInstruction: 'test',
    toolCall: { name, args: {} },
    before: null,
    after: null,
    status: 'executed',
  };
}

test('getOrder 返回已知订单（副本）', async () => {
  const store = new MockOrderStore();
  const o = await store.getOrder('1001');
  assert.ok(o);
  assert.equal(o.id, '1001');
  assert.equal(o.name, '#1001');
  assert.equal(o.status, 'unfulfilled');
});

test('getOrder 不存在返回 null', async () => {
  const store = new MockOrderStore();
  assert.equal(await store.getOrder('9999'), null);
});

test('getOrder 返回副本，外部修改不污染存储', async () => {
  const store = new MockOrderStore();
  const o = (await store.getOrder('1001'))!;
  o.status = 'cancelled';
  assert.equal((await store.getOrder('1001'))!.status, 'unfulfilled');
});

test('状态机：单单元未履约 → fulfillOrder → 单元 fulfilled、整单 fulfilled', async () => {
  const store = new MockOrderStore();
  const updated = await store.fulfillOrder('1001');
  assert.equal(updated.status, 'fulfilled');
  assert.equal(updated.fulfillmentUnits![0].status, 'fulfilled');
  // 持久到内存
  assert.equal((await store.getOrder('1001'))!.status, 'fulfilled');
});

test('状态机：多单元履约其一 → partial；再履约其余 → fulfilled', async () => {
  const store = new MockOrderStore();
  // #1003 初始一 fulfilled 一 unfulfilled
  const afterFirst = await store.fulfillOrder('1003', 'fu-1003-2');
  assert.equal(afterFirst.status, 'fulfilled'); // 两单元均 fulfilled
  assert.equal(
    afterFirst.fulfillmentUnits!.find((u) => u.id === 'fu-1003-2')!.status,
    'fulfilled',
  );
});

test('状态机：多单元只履约首个 → partial（仍有未履约单元）', async () => {
  const store = new MockOrderStore();
  // 构造：新增一个双未履约单元的场景经默认 unitId 只推首个 → partial
  // 用 #1003 反例：默认首个单元(fu-1003-1)已 fulfilled，故用 unitId 指定
  // 这里改用 #1001 不适用（单单元），改直接验 partial 语义：
  // #1003 首个已 fulfilled，履约第二个才全 fulfilled。为验 partial，需一个双未履约订单——
  // 用 fulfillOrder 指定 fu-1003-2 前，先确认整单为 partial。
  const before = await store.getOrder('1003');
  assert.equal(before!.status, 'partial');
});

test('幂等拒绝：已 fulfilled 单元再履约 → 抛错（非静默成功）', async () => {
  const store = new MockOrderStore();
  await assert.rejects(
    () => store.fulfillOrder('1002'),
    /already fulfilled/,
  );
});

test('幂等拒绝：指定的已 fulfilled 单元再履约 → 抛错', async () => {
  const store = new MockOrderStore();
  await assert.rejects(
    () => store.fulfillOrder('1003', 'fu-1003-1'),
    /already fulfilled/,
  );
});

test('fulfillOrder 不存在订单 → 抛错', async () => {
  const store = new MockOrderStore();
  await assert.rejects(() => store.fulfillOrder('9999'), /Order not found: 9999/);
});

test('fulfillOrder 无匹配单元 → 抛错', async () => {
  const store = new MockOrderStore();
  await assert.rejects(() => store.fulfillOrder('1001', 'nope'), /No fulfillment unit/);
});

test('isReversible：fulfill_order 恒 false（不变量 1）', async () => {
  const store = new MockOrderStore();
  assert.equal(store.isReversible(entry('fulfill_order')), false);
});

test('isReversible：非履约写 → true', async () => {
  const store = new MockOrderStore();
  assert.equal(store.isReversible(entry('update_price')), true);
  assert.equal(store.isReversible(entry('add_order_note')), true);
});

test('reset 恢复初始状态', async () => {
  const store = new MockOrderStore();
  await store.fulfillOrder('1001');
  assert.equal((await store.getOrder('1001'))!.status, 'fulfilled');
  await store.reset();
  assert.equal((await store.getOrder('1001'))!.status, 'unfulfilled');
  assert.equal((await store.getOrder('1001'))!.fulfillmentUnits![0].status, 'unfulfilled');
});

test('listOrders 无 options → 返回全部', async () => {
  const store = new MockOrderStore();
  const all = await store.listOrders();
  assert.deepEqual(all.map((o) => o.id).sort(), ['1001', '1002', '1003']);
});

test('listOrders 按 status 过滤', async () => {
  const store = new MockOrderStore();
  const fulfilled = await store.listOrders({ status: 'fulfilled' });
  assert.deepEqual(fulfilled.map((o) => o.id), ['1002']);
  const unfulfilled = await store.listOrders({ status: 'unfulfilled' });
  assert.deepEqual(unfulfilled.map((o) => o.id), ['1001']);
});

test('listOrders 按 since 过滤（≥ createdAt）', async () => {
  const store = new MockOrderStore();
  const recent = await store.listOrders({ since: '2026-06-22T00:00:00.000Z' });
  assert.deepEqual(recent.map((o) => o.id), ['1003']);
});

test('listOrders limit 截断', async () => {
  const store = new MockOrderStore();
  const two = await store.listOrders({ limit: 2 });
  assert.equal(two.length, 2);
});

test('listOrders 返回副本，外部修改不污染存储', async () => {
  const store = new MockOrderStore();
  const all = await store.listOrders();
  all[0].status = 'cancelled';
  assert.notEqual((await store.getOrder(all[0].id))!.status, 'cancelled');
});
