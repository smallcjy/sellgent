import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadPricingSpecs } from './loader.js';

/**
 * 加载器对拍：核心是「无 spec」与「加载失败」两种状态必须物理可区分
 * ——两者的 failed.length 分支不同，消费方走不同分支（见 types.ts / loader.ts 顶部注释）。
 */

const VALID_SPEC_A = {
  kind: 'weight_tier_markup',
  name: '基础加价',
  appliesTo: '全部商品',
  tiers: [{ minWeight: 0, maxWeight: 1, markupRate: 0.1 }],
};

const VALID_SPEC_B = {
  kind: 'weight_tier_markup',
  name: '重货加价',
  appliesTo: '重货商品',
  tiers: [{ minWeight: 1, maxWeight: 5, markupRate: 0.2 }],
};

// 不合法：tiers 区间重叠，schema 的 superRefine 会拒绝。
const INVALID_SPEC_OVERLAP = {
  kind: 'weight_tier_markup',
  name: '重叠档',
  appliesTo: '测试用',
  tiers: [
    { minWeight: 0, maxWeight: 2, markupRate: 0.1 },
    { minWeight: 1, maxWeight: 3, markupRate: 0.2 },
  ],
};

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'constraint-loader-'));
}

test('目录不存在 → {loaded:[], failed:[]}（无 spec，非错误）', async () => {
  const dir = join(tmpdir(), 'constraint-loader-does-not-exist-' + Date.now());
  const result = await loadPricingSpecs(dir);
  assert.equal(result.loaded.length, 0);
  assert.equal(result.failed.length, 0);
});

test('目录存在但为空 → {loaded:[], failed:[]}（无 spec，非错误）', async () => {
  const dir = await tempDir();
  const result = await loadPricingSpecs(dir);
  assert.equal(result.loaded.length, 0);
  assert.equal(result.failed.length, 0);
  await rm(dir, { recursive: true, force: true });
});

test('2 个合法 + 1 个不合法（区间重叠）→ loaded=2, failed=1，坏文件可定位', async () => {
  const dir = await tempDir();
  await writeFile(join(dir, 'a.json'), JSON.stringify(VALID_SPEC_A), 'utf-8');
  await writeFile(join(dir, 'b.json'), JSON.stringify(VALID_SPEC_B), 'utf-8');
  const badPath = join(dir, 'bad.json');
  await writeFile(badPath, JSON.stringify(INVALID_SPEC_OVERLAP), 'utf-8');

  const result = await loadPricingSpecs(dir);
  assert.equal(result.loaded.length, 2);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0]!.path, badPath);
  assert.ok(result.failed[0]!.reason.length > 0);

  await rm(dir, { recursive: true, force: true });
});

test('无 spec vs 加载失败：failed.length 分支明确区分（消费方走不同分支）', async () => {
  // 无 spec：目录空。
  const emptyDir = await tempDir();
  const noSpecResult = await loadPricingSpecs(emptyDir);
  if (noSpecResult.failed.length === 0) {
    // 无 spec 分支：按无约束逻辑走，不报警。
    assert.equal(noSpecResult.loaded.length, 0);
  } else {
    assert.fail('空目录不应该产生 failed 记录');
  }
  await rm(emptyDir, { recursive: true, force: true });

  // 加载失败：目录里有一个坏文件。
  const badDir = await tempDir();
  await writeFile(join(badDir, 'bad.json'), JSON.stringify(INVALID_SPEC_OVERLAP), 'utf-8');
  const failedResult = await loadPricingSpecs(badDir);
  if (failedResult.failed.length > 0) {
    // 加载失败分支：需要人关注，不能悄悄当成无约束生效。
    assert.ok(failedResult.failed.length > 0);
  } else {
    assert.fail('坏文件应该产生 failed 记录');
  }
  await rm(badDir, { recursive: true, force: true });
});

test('非 .json 后缀文件被过滤：不出现在 loaded 或 failed 中', async () => {
  const dir = await tempDir();
  await writeFile(join(dir, 'a.json'), JSON.stringify(VALID_SPEC_A), 'utf-8');
  await writeFile(join(dir, 'readme.txt'), 'not a spec, just a note', 'utf-8');

  const result = await loadPricingSpecs(dir);
  assert.equal(result.loaded.length, 1);
  assert.equal(result.failed.length, 0);

  await rm(dir, { recursive: true, force: true });
});

test('JSON 语法本身损坏 → 落进 failed（单文件隔离，不拖垮其余文件）', async () => {
  const dir = await tempDir();
  await writeFile(join(dir, 'good.json'), JSON.stringify(VALID_SPEC_A), 'utf-8');
  const brokenPath = join(dir, 'broken.json');
  await writeFile(brokenPath, '{not valid json', 'utf-8');

  const result = await loadPricingSpecs(dir);
  assert.equal(result.loaded.length, 1);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0]!.path, brokenPath);
  assert.ok(result.failed[0]!.reason.length > 0);

  await rm(dir, { recursive: true, force: true });
});
