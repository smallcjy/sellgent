import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getWorkflowTemplateTool } from './getWorkflowTemplate.js';

/**
 * get_workflow_template 只读工具对拍（v0.3.3）。
 * 断言：kind:read/baseRisk:low、已知 id 返回完整指南、未知 id 显式报错（安全降级可区分性）、
 * 静态断言本文件源码不含任何写方法调用字样（结构红线：handler 连 stores 都拿不到）。
 */

test('get_workflow_template：kind=read、baseRisk=low', () => {
  assert.equal(getWorkflowTemplateTool.kind, 'read');
  assert.equal(getWorkflowTemplateTool.baseRisk, 'low');
});

test('get_workflow_template：已知 id（restock_for_promotion）返回完整指南', async () => {
  const raw = await getWorkflowTemplateTool.handler({ templateId: 'restock_for_promotion' }, undefined as any);
  const out = JSON.parse(raw as string);
  assert.equal(out.id, 'restock_for_promotion');
  assert.ok(Array.isArray(out.steps) && out.steps.length > 0);
  assert.ok(Array.isArray(out.constraints) && out.constraints.length > 0);
  assert.ok(Array.isArray(out.redFlags) && out.redFlags.length > 0);
});

test('get_workflow_template：已知 id（competitor_price_response）返回完整指南', async () => {
  const raw = await getWorkflowTemplateTool.handler({ templateId: 'competitor_price_response' }, undefined as any);
  const out = JSON.parse(raw as string);
  assert.equal(out.id, 'competitor_price_response');
  assert.ok(Array.isArray(out.steps) && out.steps.length > 0);
  assert.ok(Array.isArray(out.constraints) && out.constraints.length > 0);
  assert.ok(Array.isArray(out.redFlags) && out.redFlags.length > 0);
});

test('get_workflow_template：未知 id → 显式报错（含 "Unknown"，安全降级可区分性）', async () => {
  await assert.rejects(
    () => getWorkflowTemplateTool.handler({ templateId: 'not_a_real_template' }, undefined as any),
    /Unknown/,
  );
});

test('get_workflow_template：argsSchema 校验', () => {
  assert.ok(getWorkflowTemplateTool.argsSchema.safeParse({ templateId: 'restock_for_promotion' }).success);
  assert.ok(!getWorkflowTemplateTool.argsSchema.safeParse({ templateId: '' }).success);
  assert.ok(!getWorkflowTemplateTool.argsSchema.safeParse({}).success);
});

test('get_workflow_template：结构红线——源码不含任何写方法调用字样（handler 连 stores 都拿不到）', () => {
  const __filename = fileURLToPath(import.meta.url);
  const selfDir = path.dirname(__filename);
  const implSource = fs.readFileSync(path.join(selfDir, 'getWorkflowTemplate.ts'), 'utf-8');
  const writeCallPattern = /\b(setPrice|setStock|adjustStock|fulfillOrder|addOrderNote)\s*\(/;
  assert.ok(!writeCallPattern.test(implSource));
});
