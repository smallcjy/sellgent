import { z } from 'zod';
import type { Tool } from '../../tools/registry.js';
import { filterCandidates } from './filter.js';
import type { FilterSpec } from './types.js';

/**
 * 只读领域工具 find_products（v0.3.1，§4.4 / NF-1.2 / V-01 / V-02 / V-03）。
 *
 * 承载「筛选 + 候选规划」领域意图。kind:'read' → 走 loop.ts 读批（executeRead），直接执行
 * 不确认（沿用 v0.0.1 读语义），与写防护物理隔离（不变量 1）。
 *
 * 结构红线（不变量 1 / V-02）：handler 只调 store.list（读）+ filterCandidates（纯函数）——
 * 结构上无写能力。把候选 + 限定 id 描述回 LLM；LLM 据此在同轮 / 下轮发既有 update_price /
 * update_stock 写，逐个过确认门。本工具绝不调 store 写方法、绝不发写。
 */

const argsSchema = z.object({
  stockLt: z.number().optional(),
  stockGt: z.number().optional(),
  priceBetween: z.tuple([z.number(), z.number()]).optional(),
  titleContains: z.string().optional(),
  variantLevel: z.boolean().optional(),
}) satisfies z.ZodType<FilterSpec>;

type Args = z.infer<typeof argsSchema>;

export const findProductsTool: Tool<Args> = {
  name: 'find_products',
  kind: 'read', // ★只读：走 executeRead 不确认；结构上无写能力（handler 只调 store.list）
  description:
    'Find products matching stock/price/title criteria. Read-only: returns matching candidates ' +
    'with their qualified ids so you can then issue update_price / update_stock for each candidate. ' +
    'Does NOT modify anything. Set variantLevel=true to evaluate and return per-variant candidates.',
  argsSchema,
  jsonSchema: {
    type: 'object',
    properties: {
      stockLt: { type: 'number', description: 'Match products whose stock is below this value.' },
      stockGt: { type: 'number', description: 'Match products whose stock is above this value.' },
      priceBetween: {
        type: 'array',
        items: { type: 'number' },
        minItems: 2,
        maxItems: 2,
        description: 'Match products whose price is within [min, max] (inclusive).',
      },
      titleContains: {
        type: 'string',
        description: 'Match products whose title contains this keyword (approximates a category).',
      },
      variantLevel: {
        type: 'boolean',
        description:
          'When true, evaluate each variant and return per-variant candidates (qualified ids ::variant=...).',
      },
    },
    additionalProperties: false,
  },
  async handler(args, stores) {
    const all = await stores.product.list(); // 只读拉全量（适配器内分页 / 限流，领域层不碰）
    const candidates = filterCandidates(all, args); // 确定性筛选纯函数
    // 返回候选 + 可读建议（LLM 据此发既有写工具；这里绝不调 store 写，不变量 1）。
    return JSON.stringify({ count: candidates.length, candidates });
  },
};
