import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runReadBatch, pickConcurrency, type ReadBatchOptions } from './readBatch.js';
import { CostThrottle } from './costThrottle.js';
import type { ThrottleStatus } from './cost.js';
import type { Product } from '../../domain/product.js';

/**
 * 只读批动态并发池（v0.2.2，§4.4 / NF-4.1 / 验收 11）。确定性，无网络。
 * 覆盖：pickConcurrency 随水位分档、补位池上限内调度、单项失败隔离、结果按 id 对齐。
 */

const status = (cur: number, rate = 50, max = 1000): ThrottleStatus => ({
  maximumAvailable: max,
  currentlyAvailable: cur,
  restoreRate: rate,
});

const product = (id: string): Product => ({ id, title: `P${id}`, price: 1, stock: 1 });

function noThrottle(): CostThrottle {
  return new CostThrottle({ estimatedPageCost: 50, maxBackoffMs: 0, clock: { now: () => 0, sleep: async () => {} } });
}

// ── pickConcurrency 分档 ────────────────────────────────────────────────

test('pickConcurrency：无认知 → 1（最保守）', () => {
  assert.equal(pickConcurrency(null, 3), 1);
});

test('pickConcurrency：水位充足（≥50%）→ 上限', () => {
  assert.equal(pickConcurrency(status(600), 3), 3);
});

test('pickConcurrency：偏紧（20%~50%）→ 收敛一半（向上取整）', () => {
  assert.equal(pickConcurrency(status(300), 3), 2); // ceil(3/2)=2
  assert.equal(pickConcurrency(status(300), 4), 2);
});

test('pickConcurrency：很紧（<20%）→ 串行 1', () => {
  assert.equal(pickConcurrency(status(100), 3), 1);
});

test('pickConcurrency：maximumAvailable<=0 → 1', () => {
  assert.equal(pickConcurrency(status(0, 50, 0), 3), 1);
});

test('pickConcurrency：上限非法（0）兜底为 1', () => {
  assert.equal(pickConcurrency(status(600), 0), 1);
});

// ── runReadBatch 补位池 ──────────────────────────────────────────────────

test('runReadBatch：全部成功，结果按 id 对齐', async () => {
  const ids = ['1', '2', '3', '4'];
  const out = await runReadBatch(ids, async (id) => product(id), noThrottle(), { maxConcurrency: 2 });
  assert.deepEqual(out.map((p) => p.id), ['1', '2', '3', '4']);
});

test('runReadBatch：单项失败隔离（记 null 不中断整批），缺失剔除', async () => {
  const ids = ['1', '2', '3'];
  const out = await runReadBatch(
    ids,
    async (id) => {
      if (id === '2') throw new Error('boom');
      return product(id);
    },
    noThrottle(),
    { maxConcurrency: 3 },
  );
  assert.deepEqual(out.map((p) => p.id), ['1', '3']);
});

test('runReadBatch：fetchOne 返回 null 的项被剔除', async () => {
  const ids = ['1', '2', '3'];
  const out = await runReadBatch(ids, async (id) => (id === '2' ? null : product(id)), noThrottle(), {
    maxConcurrency: 3,
  });
  assert.deepEqual(out.map((p) => p.id), ['1', '3']);
});

test('runReadBatch：并发不超过 pickConcurrency 选出的上限（水位足 → 上限 2）', async () => {
  const ids = ['1', '2', '3', '4', '5'];
  let active = 0;
  let peak = 0;
  const throttle = noThrottle();
  throttle.observe(status(900)); // 水位足 → 上限
  const out = await runReadBatch(
    ids,
    async (id) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return product(id);
    },
    throttle,
    { maxConcurrency: 2 },
  );
  assert.equal(peak, 2); // 上限内
  assert.equal(out.length, 5);
});

test('runReadBatch：水位很紧 → 串行（peak=1）', async () => {
  const ids = ['1', '2', '3'];
  let active = 0;
  let peak = 0;
  const throttle = noThrottle();
  throttle.observe(status(50)); // <20% → 串行
  await runReadBatch(
    ids,
    async (id) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return product(id);
    },
    throttle,
    { maxConcurrency: 3 },
  );
  assert.equal(peak, 1);
});

test('runReadBatch：空 ids → 返回空数组（不卡死）', async () => {
  const out = await runReadBatch([], async (id) => product(id), noThrottle(), { maxConcurrency: 3 });
  assert.deepEqual(out, []);
});

test('runReadBatch：所有 id 都被处理一次（补位池覆盖完整）', async () => {
  const ids = ['1', '2', '3', '4', '5', '6', '7'];
  const seen: string[] = [];
  const throttle = noThrottle();
  throttle.observe(status(900));
  await runReadBatch(
    ids,
    async (id) => {
      seen.push(id);
      return product(id);
    },
    throttle,
    { maxConcurrency: 3 },
  );
  assert.deepEqual([...seen].sort(), [...ids].sort());
});
