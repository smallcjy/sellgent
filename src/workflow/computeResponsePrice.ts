import { z } from 'zod';
import type { Tool } from '../tools/registry.js';

/**
 * 只读工具 compute_response_price（v0.3.3，核心设计原则 §3「工作流模板是核心价值」）。
 *
 * 承载「竞品降价响应」模板里的定价计算步骤：给定当前价、竞品价、封顶跌幅比例，算出
 * 跟进但不超封顶的响应价。纯算术、零副作用，供 LLM 在调用 update_price 前先算出目标价。
 *
 * 结构红线：handler 签名故意省略 stores 参数——纯确定性计算，物理上够不到任何 store，
 * 结构上无写能力（与 get_workflow_template 的「handler 不接收 stores」红线同构）。
 *
 * 本工具算出的价即使在封顶内，也不代表放行：系统对大幅降价另有独立的强制硬门检查
 * （hard-gate），是另一条独立生效的红线——之后调用 update_price 时仍可能被强制人工
 * 二次确认（gate.ts 不变量 2「策略再宽松也打不穿」）。
 */

/** 响应价 = max(竞品价, 当前价×(1−封顶跌幅比例))——跟进竞品但跌幅不超封顶。 */
export function computeResponsePrice(currentPrice: number, competitorPrice: number, cap: number): number {
  const floor = currentPrice * (1 - cap);
  return Math.max(competitorPrice, floor);
}

const argsSchema = z.object({
  currentPrice: z.number().positive(),
  competitorPrice: z.number().positive(),
  dropCapPct: z.number().min(0).max(1).optional(),
});

type Args = z.infer<typeof argsSchema>;

export function makeComputeResponsePriceTool(defaultCapPct: number): Tool<Args> {
  return {
    name: 'compute_response_price',
    kind: 'read', // ★只读：走 executeRead 不确认；结构上无写能力（handler 不接收 stores）
    baseRisk: 'low',
    description:
      'Pure read-only deterministic calculation: max(competitorPrice, currentPrice*(1-cap)). ' +
      'Computes a capped response price to follow a competitor price drop without dropping more than ' +
      'the configured cap. Does NOT modify any price. Note: the system has an independent hard-gate check ' +
      'on steep price drops — even if the drop computed here stays within the cap, a subsequent ' +
      'update_price call may still be forced to manual double-confirmation by that separate red line.',
    argsSchema,
    jsonSchema: {
      type: 'object',
      properties: {
        currentPrice: { type: 'number', description: 'The product\'s current price.' },
        competitorPrice: { type: 'number', description: 'The competitor\'s price to follow.' },
        dropCapPct: {
          type: 'number',
          description:
            'Max allowed drop ratio from currentPrice, in [0,1] (e.g. 0.3 = never drop more than 30%). ' +
            'Optional — defaults to the configured cap when omitted.',
        },
      },
      required: ['currentPrice', 'competitorPrice'],
      additionalProperties: false,
    },
    async handler(args) {
      // 纯算术：不接收 stores，结构上无写能力。
      const cap = args.dropCapPct ?? defaultCapPct;
      const responsePrice = computeResponsePrice(args.currentPrice, args.competitorPrice, cap);
      return JSON.stringify({ responsePrice, cap });
    },
  };
}
