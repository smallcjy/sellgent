import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { filterOrders, planFulfillment, findOrdersTool } from './orderIntent.js';
import type { OrderStore } from '../orderStore.js';
import type { Order } from '../order.js';
import type { StoreBundle } from '../../tools/registry.js';
import { MockProductStore } from '../../mock/mockProductStore.js';

/**
 * 订单意图层单测（v0.3.2，§4.5 / 不变量 8 / V-08）。
 * 注入固定 Order[] 穷举纯函数；注入桩 store 断言 find_orders kind:read + 只读（fulfill 计数 0）。
 * 结构红线：源码 grep 断言 orderIntent.ts 物理无写调用。零 LLM / 零网络。
 */

const NOW = new Date('2026-07-01T00:00:00.000Z');

const SEED: Order[] = [
  { id: '1001', name: '#1001', status: 'unfulfilled', createdAt: '2026-06-30T00:00:00.000Z', total: { amount: '59.00', currency: 'USD' }, lineItems: [] },
  { id: '1002', name: '#1002', status: 'fulfilled', createdAt: '2026-06-20T00:00:00.000Z', total: { amount: '129.00', currency: 'USD' }, lineItems: [] },
  { id: '1003', name: '#1003', status: 'unfulfilled', createdAt: '2026-05-01T00:00:00.000Z', total: { amount: '299.00', currency: 'USD' }, lineItems: [] },
];

/** 桩 order store：记 list 调用 + fulfill 写调用计数（写应恒为 0，不变量 8）。 */
function stubStore(): { store: OrderStore; fulfillCalls: () => number; listCalls: () => number } {
  let fulfills = 0;
  let lists = 0;
  const store: OrderStore = {
    async listOrders() {
      lists++;
      return SEED.map((o) => ({ ...o }));
    },
    async getOrder() {
      return null;
    },
    async fulfillOrder() {
      fulfills++;
      throw new Error('should never be called');
    },
    async reset() {},
  };
  return { store, fulfillCalls: () => fulfills, listCalls: () => lists };
}

function bundle(order: OrderStore): StoreBundle {
  return { product: new MockProductStore(), order };
}

test('filterOrders：按 status 精确匹配', () => {
  const out = filterOrders(SEED, { status: 'unfulfilled' }, NOW);
  assert.deepEqual(out.map((o) => o.id).sort(), ['1001', '1003']);
});

test('filterOrders：无 spec → 全量返回', () => {
  assert.equal(filterOrders(SEED, {}, NOW).length, 3);
});

test('filterOrders：sinceDays 按 createdAt 过滤（近 15 天）', () => {
  // NOW=07-01：1001(06-30) 命中；1002(06-20) 命中；1003(05-01) 出局
  const out = filterOrders(SEED, { sinceDays: 15 }, NOW);
  assert.deepEqual(out.map((o) => o.id).sort(), ['1001', '1002']);
});

test('filterOrders：status + sinceDays AND 组合', () => {
  const out = filterOrders(SEED, { status: 'unfulfilled', sinceDays: 15 }, NOW);
  assert.deepEqual(out.map((o) => o.id), ['1001']); // 1003 太旧出局
});

test('planFulfillment：候选 → fulfill_order 调用意图序列（name + args.orderId）', () => {
  const planned = planFulfillment([SEED[0], SEED[2]]);
  assert.deepEqual(planned, [
    { name: 'fulfill_order', args: { orderId: '1001' } },
    { name: 'fulfill_order', args: { orderId: '1003' } },
  ]);
});

test('find_orders：kind=read（走读批，不确认）', () => {
  assert.equal(findOrdersTool.kind, 'read');
});

test('find_orders：命中候选正确，且只读（listOrders 调用、fulfill 零调用，不变量 8 / V-08）', async () => {
  const { store, fulfillCalls, listCalls } = stubStore();
  const raw = await findOrdersTool.handler({ status: 'unfulfilled' }, bundle(store));
  const out = JSON.parse(raw as string);
  assert.equal(out.count, 2); // 1001 / 1003 unfulfilled
  assert.deepEqual(out.candidates.map((c: any) => c.id).sort(), ['1001', '1003']);
  assert.equal(listCalls(), 1); // 只读拉一次
  assert.equal(fulfillCalls(), 0); // ★绝不履约（结构红线）
});

test('find_orders：argsSchema 校验', () => {
  assert.ok(findOrdersTool.argsSchema.safeParse({ status: 'unfulfilled' }).success);
  assert.ok(findOrdersTool.argsSchema.safeParse({ sinceDays: 7 }).success);
  assert.ok(findOrdersTool.argsSchema.safeParse({}).success);
  assert.ok(!findOrdersTool.argsSchema.safeParse({ status: 'nope' }).success);
  assert.ok(!findOrdersTool.argsSchema.safeParse({ sinceDays: 'x' }).success);
});

test('结构红线（不变量 8 / V-08）：orderIntent.ts 源码物理无写调用', () => {
  const src = readFileSync(fileURLToPath(new URL('./orderIntent.ts', import.meta.url)), 'utf8');
  // 去掉注释行后检查：绝不出现 fulfillOrder 调用、裸 fetch、GraphQL post 等写通路符号。
  const code = src
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('*') && !l.trimStart().startsWith('//'))
    .join('\n');
  assert.doesNotMatch(code, /\.fulfillOrder\s*\(/);
  assert.doesNotMatch(code, /\bfetch\s*\(/);
  assert.doesNotMatch(code, /gqlPost|graphql/i);
});
