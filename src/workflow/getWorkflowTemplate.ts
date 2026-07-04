import { z } from 'zod';
import type { Tool } from '../tools/registry.js';
import { TEMPLATES } from './templates.js';

/**
 * 只读工具 get_workflow_template（v0.3.3，核心设计原则 §3「工作流模板是核心价值」）。
 *
 * 从内置模板表（templates.ts）按 id 查表，把模板的指南性字段（steps/constraints/redFlags 等）
 * 透出给 LLM。LLM 据此逐个调用模板引用的既有工具（find_products / update_price / update_stock /
 * ...），每个写调用仍过既有确认门（gate.ts）——本工具不新造任何判定或执行路径。
 *
 * 结构红线：handler 签名故意省略 stores 参数——本工具纯内存查表（TEMPLATES 是内存常量），
 * 物理上够不到任何 store，结构上无写能力（与 find_products 的「只调 store.list」红线同构，
 * 但本工具更进一步：连 store 引用都拿不到）。
 */

const argsSchema = z.object({
  templateId: z.string().min(1),
});

type Args = z.infer<typeof argsSchema>;

export const getWorkflowTemplateTool: Tool<Args> = {
  name: 'get_workflow_template',
  kind: 'read', // ★只读：走 executeRead 不确认；结构上无写能力（handler 不接收 stores）
  baseRisk: 'low',
  description:
    'Look up a built-in workflow template by id and return its SOP guide (steps/constraints/red flags). ' +
    'Two built-in templates are available — pick the one matching user intent: ' +
    '"restock_for_promotion" — restock a set of products to a target stock level ahead of a promotion; ' +
    '"competitor_price_response" — respond to a competitor price drop by computing and applying a capped price. ' +
    'Call this tool first to get the guide, then issue the existing tools referenced by its steps one by one.',
  argsSchema,
  jsonSchema: {
    type: 'object',
    properties: {
      templateId: {
        type: 'string',
        description: 'The template id, e.g. "restock_for_promotion" or "competitor_price_response".',
      },
    },
    required: ['templateId'],
    additionalProperties: false,
  },
  async handler(args) {
    // 纯内存查表：不接收 stores，结构上无写能力。
    const template = TEMPLATES[args.templateId];
    if (!template) {
      // 安全降级可区分性：查不到必须显式报错，绝不返回空字符串 / 空对象 / null。
      throw new Error('Unknown template id: ' + args.templateId);
    }
    const { id, name, triggerParams, steps, constraints, redFlags } = template;
    return JSON.stringify({ id, name, triggerParams, steps, constraints, redFlags });
  },
};
