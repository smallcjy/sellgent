import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OperationLog } from './operationLog.js';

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
  // 不含凭证（NF-3.1）
  assert.ok(!/sk-|apiKey|api_key/i.test(await readFile(path, 'utf-8')));
  await rm(dir, { recursive: true, force: true });
});
