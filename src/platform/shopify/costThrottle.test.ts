import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CostThrottle, type Clock } from './costThrottle.js';
import type { ThrottleStatus } from './cost.js';

/**
 * cost 漏桶节流器（v0.2.2，§4.2 / NF-3.2 / NF-3.3 / NF-3.5 / 验收 8 / 9）。
 * 用 fake clock 断言「按 restoreRate 算的等待时长」，不真 sleep（NF-6.1）。
 */

/** fake clock：记录每次 sleep 的 ms，不真等；now 可手动推进。 */
function fakeClock(): { clock: Clock; sleeps: number[]; setNow: (t: number) => void } {
  let t = 0;
  const sleeps: number[] = [];
  const clock: Clock = {
    now: () => t,
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms; // 推进虚拟时钟
    },
  };
  return { clock, sleeps, setNow: (v) => (t = v) };
}

const status = (cur: number, rate = 50, max = 1000): ThrottleStatus => ({
  maximumAvailable: max,
  currentlyAvailable: cur,
  restoreRate: rate,
});

test('acquire：无认知（尚未 observe）→ 直接放行，不等待（降级）', async () => {
  const { clock, sleeps } = fakeClock();
  const t = new CostThrottle({ estimatedPageCost: 50, maxBackoffMs: 30_000, clock });
  await t.acquire();
  assert.deepEqual(sleeps, []);
});

test('acquire：水位足 → 直接放行不等待', async () => {
  const { clock, sleeps } = fakeClock();
  const t = new CostThrottle({ estimatedPageCost: 50, maxBackoffMs: 30_000, clock });
  t.observe(status(900));
  await t.acquire();
  assert.deepEqual(sleeps, []);
});

test('acquire：水位不足 → 按 restoreRate 算等待回填', async () => {
  const { clock, sleeps } = fakeClock();
  const t = new CostThrottle({ estimatedPageCost: 50, maxBackoffMs: 30_000, clock });
  t.observe(status(10, 50)); // 缺口 40 点，50 点/秒 → 800ms
  await t.acquire();
  assert.deepEqual(sleeps, [800]);
});

test('acquire：等待时长封顶 maxBackoffMs（防死等）', async () => {
  const { clock, sleeps } = fakeClock();
  const t = new CostThrottle({ estimatedPageCost: 5000, maxBackoffMs: 2000, clock });
  t.observe(status(0, 1)); // 缺口 5000 点，1 点/秒 → 5_000_000ms，应被封顶
  await t.acquire();
  assert.deepEqual(sleeps, [2000]);
});

test('acquire：等待后乐观推进本地估计，避免连续 acquire 重复全额等待', async () => {
  const { clock, sleeps } = fakeClock();
  const t = new CostThrottle({ estimatedPageCost: 50, maxBackoffMs: 30_000, clock });
  t.observe(status(10, 50)); // 第一次缺口 40 → 800ms，等后水位 ≈ 10 + 0.8*50 = 50
  await t.acquire();
  await t.acquire(); // 水位已够（50 ≥ 50）→ 不再等
  assert.deepEqual(sleeps, [800]);
});

test('acquire：非法 restoreRate（0）→ 不主动节流（降级）', async () => {
  const { clock, sleeps } = fakeClock();
  const t = new CostThrottle({ estimatedPageCost: 50, maxBackoffMs: 30_000, clock });
  t.observe(status(0, 0));
  await t.acquire();
  assert.deepEqual(sleeps, []);
});

test('observe：null 不覆盖既有认知（保留降级态）', async () => {
  const { clock, sleeps } = fakeClock();
  const t = new CostThrottle({ estimatedPageCost: 50, maxBackoffMs: 30_000, clock });
  t.observe(status(900));
  t.observe(null); // 不应清掉认知
  await t.acquire(); // 水位 900 足够 → 不等
  assert.deepEqual(sleeps, []);
  assert.deepEqual(t.snapshot, status(900));
});

test('backoffFor：据 throttleStatus 算回填等待', async () => {
  const { clock, sleeps } = fakeClock();
  const t = new CostThrottle({ estimatedPageCost: 50, maxBackoffMs: 30_000, clock });
  await t.backoffFor(status(0, 50)); // 缺口 max(50-0,50)=50，50点/秒 → 1000ms
  assert.deepEqual(sleeps, [1000]);
});

test('backoffFor：至少等 1 秒回填量（即便水位看起来够）', async () => {
  const { clock, sleeps } = fakeClock();
  const t = new CostThrottle({ estimatedPageCost: 50, maxBackoffMs: 30_000, clock });
  await t.backoffFor(status(200, 50)); // 缺口 max(50-200,50)=50 → 1000ms（命中即至少退一拍）
  assert.deepEqual(sleeps, [1000]);
});

test('backoffFor：无 status → 保守兜底退避（封顶 1s 与 maxBackoffMs 取小）', async () => {
  const { clock, sleeps } = fakeClock();
  const t = new CostThrottle({ estimatedPageCost: 50, maxBackoffMs: 30_000, clock });
  await t.backoffFor(null);
  assert.deepEqual(sleeps, [1000]);
});

test('backoffFor：无 status 且 maxBackoffMs 很小 → 取 maxBackoffMs', async () => {
  const { clock, sleeps } = fakeClock();
  const t = new CostThrottle({ estimatedPageCost: 50, maxBackoffMs: 300, clock });
  await t.backoffFor(null);
  assert.deepEqual(sleeps, [300]);
});

test('backoffFor：退避时长封顶 maxBackoffMs', async () => {
  const { clock, sleeps } = fakeClock();
  const t = new CostThrottle({ estimatedPageCost: 5000, maxBackoffMs: 2000, clock });
  await t.backoffFor(status(0, 1)); // 巨大缺口 → 封顶 2000
  assert.deepEqual(sleeps, [2000]);
});

test('snapshot：observe 后反映最新水位', () => {
  const t = new CostThrottle({ estimatedPageCost: 50, maxBackoffMs: 30_000 });
  assert.equal(t.snapshot, null);
  t.observe(status(500));
  assert.deepEqual(t.snapshot, status(500));
});
