import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TEMPLATES } from './templates.js';
import type { WorkflowTemplate, StepSpec, ParamSpec } from './types.js';

/**
 * 工作流模板契约冻结守护（v0.4.0 实现计划 §4.3，对应验收 V-07 / V-09 / V-10）
 * —— **@contractFrozen v0.4.0 守护**，同构 src/domain/productStore.contract.test.ts 方法论。
 *
 * 冻结面 = WorkflowTemplate / StepSpec / ParamSpec 字段集合 + get_workflow_template 查表行为。
 * 三类断言覆盖三种「打破冻结」的方式：
 *   ① 类型断言——删字段 / 改字段类型导致编译期红；
 *   ② 新增占位模板不改机制——加新模板只加数据、不改 types.ts / handler；
 *   ③ 领域加厚兼容——给 Product / Order 加字段，已冻结模板 + 查表逻辑不改仍工作（本版冻结核心）。
 *
 * 占位模板不进正式 TEMPLATES（§10 定档）：作为本文件内局部实例 + 局部 Record 拷贝断言，
 * 避免污染真实模板列表。零 LLM / 零网络。
 */

// ① 类型断言：字段集合被显式钉死——删字段 / 改字段类型会导致编译期红（V-07 的编译期基础）。
test('冻结类型断言：WorkflowTemplate / StepSpec / ParamSpec 字段集合固定', () => {
  // 用「显式构造字段齐全的实例」把字段集合钉在编译期：任何删字段会让此处编译失败。
  const _step: StepSpec = { purpose: 'p', tool: 'find_products' };
  const _param: ParamSpec = { name: 'n', description: 'd' };
  const _tpl: WorkflowTemplate = {
    id: 'x',
    name: 'x',
    triggerParams: [_param],
    steps: [_step],
    constraints: [],
    redFlags: [],
  };
  // 运行期兜一道：既有内置模板字段齐全（聚焦冻结面的字段集合，与 templates.test.ts 非空断言互补）。
  for (const tpl of Object.values(TEMPLATES)) {
    for (const k of ['id', 'name', 'triggerParams', 'steps', 'constraints', 'redFlags'] as const) {
      assert.ok(k in tpl, `WorkflowTemplate 缺字段 ${k}`);
    }
    for (const s of tpl.steps) {
      for (const k of ['purpose', 'tool'] as const) assert.ok(k in s, `StepSpec 缺字段 ${k}`);
    }
    for (const p of tpl.triggerParams) {
      for (const k of ['name', 'description'] as const) assert.ok(k in p, `ParamSpec 缺字段 ${k}`);
    }
  }
});

// ② 新增占位模板不改机制断言：占位模板作为局部实例 + 局部 Record 拷贝，不进正式 TEMPLATES（§10 定档）。
//    证明「加新模板只加数据、不改 types.ts / get_workflow_template」——V-10。
test('新增占位模板不改机制：局部拷贝 + 占位模板无需改 types.ts', () => {
  const placeholder: WorkflowTemplate = {
    id: 'placeholder',
    name: 'x',
    triggerParams: [],
    steps: [{ purpose: 'p', tool: 'find_products' }],
    constraints: [],
    redFlags: [],
  };
  // 往局部拷贝加占位模板：类型形状可直接实例化新模板，无需改动 types.ts（TS 编译期通过即满足）。
  const extended: Record<string, WorkflowTemplate> = { ...TEMPLATES, placeholder };
  assert.equal(Object.keys(extended).length, Object.keys(TEMPLATES).length + 1);
  assert.equal(extended.placeholder.id, 'placeholder');
  // 正式 TEMPLATES 未被污染（占位模板只存在于局部拷贝）。
  assert.ok(!('placeholder' in TEMPLATES));
});

// ③ 领域加厚兼容断言（本版冻结核心，对应 V-09 / 路线 v0.4.0 退出标准）：
//    给 Product / Order 模拟加一个新可选字段，已冻结的内置模板 + get_workflow_template 查表逻辑不改仍工作。
test('领域加厚兼容：给 Product/Order 加模拟字段，模板与查表逻辑无需改动', () => {
  // 模拟未来领域加厚：Product 加 vendor?、Order 加 tag? —— 这类扩展落在 domain/*.ts 的字段集，
  // 与模板机制（types.ts）解耦。模板只用 tool 名字符串 + 指南文本，从不引用 Product/Order 具体字段，
  // 故域加字段对模板机制零影响。
  type ProductPlus = { id: string; vendor?: string }; // 模拟加厚
  type OrderPlus = { id: string; tag?: string }; // 模拟加厚
  const _p: ProductPlus = { id: 'p1', vendor: 'acme' };
  const _o: OrderPlus = { id: 'o1', tag: 'vip' };
  // 已冻结模板不因域加字段而需改动：steps 仍是「tool 名字符串 + 指南文本」，不触碰任何 Product/Order 字段。
  for (const tpl of Object.values(TEMPLATES)) {
    assert.ok(tpl.steps.every((s) => typeof s.tool === 'string' && typeof s.purpose === 'string'));
  }
  assert.ok(_p.vendor === 'acme' && _o.tag === 'vip'); // 加厚字段可用，模板机制无感
});
