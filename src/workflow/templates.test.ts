import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TEMPLATES } from './templates.js';
import type { WorkflowTemplate } from './types.js';

/**
 * 工作流模板数据表对拍（v0.3.x，对应验收 V-01）。
 * 断言：内置模板字段齐全、steps 引用的 tool 都在既有工具白名单内、类型与数据物理解耦
 * （新增模板只需加数据，不用改 types.ts）。零 LLM / 零网络。
 */

const KNOWN_TOOLS = [
  'find_products',
  'find_orders',
  'update_price',
  'update_stock',
  'fulfill_order',
  'compute_response_price',
  'assess_stock_impact',
  'assess_order_impact',
];

test('内置模板字段齐全（id/name/triggerParams/steps/constraints/redFlags 均非空）', () => {
  for (const [key, tpl] of Object.entries(TEMPLATES)) {
    assert.ok(tpl.id, `${key}: id 非空`);
    assert.ok(tpl.name, `${key}: name 非空`);
    assert.ok(tpl.triggerParams.length > 0, `${key}: triggerParams 非空`);
    assert.ok(tpl.steps.length > 0, `${key}: steps 非空`);
    assert.ok(tpl.constraints.length > 0, `${key}: constraints 非空`);
    assert.ok(tpl.redFlags.length > 0, `${key}: redFlags 非空`);
  }
});

test('每个模板 steps 引用的 tool 都在既有工具白名单内', () => {
  for (const [key, tpl] of Object.entries(TEMPLATES)) {
    for (const step of tpl.steps) {
      assert.ok(
        KNOWN_TOOLS.includes(step.tool),
        `${key}: step.tool "${step.tool}" 不在白名单内`,
      );
    }
  }
});

// 解耦断言（关键，对应验收 V-01）：往一个局部拷贝（不修改 TEMPLATES 本身）加一个占位模板，
// 证明类型形状可以直接实例化新模板、无需改动 types.ts。TypeScript 编译期通过即满足解耦要求。
test('类型与数据解耦：新增模板无需改 types.ts（局部拷贝 + 占位模板）', () => {
  const placeholder: WorkflowTemplate = {
    id: 'placeholder',
    name: 'x',
    triggerParams: [],
    steps: [{ purpose: 'p', tool: 'find_products' }],
    constraints: [],
    redFlags: [],
  };
  const extended: Record<string, WorkflowTemplate> = { ...TEMPLATES, placeholder_template: placeholder };
  assert.ok(placeholder.id === 'placeholder');
  assert.equal(Object.keys(extended).length, Object.keys(TEMPLATES).length + 1);
});
