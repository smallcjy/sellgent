import { z } from 'zod';
import type { Tool } from './registry.js';
import type { PricingSpec } from '../constraint/types.js';
import { evaluateSpec } from '../constraint/evaluate.js';

/**
 * 只读工具 compute_listing_price（声明式约束层对外暴露的算价工具）。
 *
 * 承载「上品算价」这一步：LLM 只从已加载的 spec 集合里按名字选一个、报出 cost/weight，
 * 具体的分档 / 加价率 / cap / floor 由 spec 文件（确定性数据）决定，求值逻辑复用
 * evaluateSpec（constraint/evaluate.ts），本工具不重新实现任何计算。
 *
 * argsSchema 用 .strict() 是本工具的红线：只声明 specName/cost/weight 三个字段，
 * 不给 tiers/markupRate/cap/floor 等任何公式参数开口子——哪怕 LLM 在 prompt 里被
 * 诱导「按这个加价率算」，schema 层就物理拒绝，不必等到 handler 里再判断。
 *
 * handler 签名故意省略 stores 参数（与 computeResponsePrice 同一范式）：这是纯算术
 * 查表 + 求值，物理上够不到任何 store，结构上无写能力，不需要也不应该经过确认门。
 */

const argsSchema = z
  .object({
    specName: z.string().min(1),
    cost: z.number().nonnegative(),
    weight: z.number().nonnegative(),
  })
  .strict();

type Args = z.infer<typeof argsSchema>;

export function makeComputeListingPriceTool(specs: PricingSpec[]): Tool<Args> {
  // 只读快照：闭包捕获传入时的 spec 集合，handler 不会也不能修改它。
  const byName = new Map(specs.map((s) => [s.name, s]));

  return {
    name: 'compute_listing_price',
    kind: 'read',
    baseRisk: 'low',
    description:
      'Deterministic listing price from a chosen pricing spec + cost + weight. ' +
      'You only SELECT which spec applies (by name) and provide cost/weight; you never compute the price ' +
      'or override any formula parameter. Returns { price, belowCostHint, spec }. belowCostHint is an ADVISORY ' +
      'flag (price < cost) based on the cost you passed — NOT a safety verdict and NOT a gate.',
    argsSchema,
    jsonSchema: {
      type: 'object',
      properties: {
        specName: {
          type: 'string',
          description: 'Name of the pricing spec to apply, as listed among loaded specs.',
        },
        cost: {
          type: 'number',
          description: 'The product cost, in yuan; must be non-negative.',
          minimum: 0,
        },
        weight: {
          type: 'number',
          description: 'The product weight, used to pick the applicable tier; must be non-negative.',
          minimum: 0,
        },
      },
      required: ['specName', 'cost', 'weight'],
      additionalProperties: false,
    },
    async handler(args) {
      const spec = byName.get(args.specName);
      if (!spec) {
        throw new Error(`Unknown pricing spec: ${args.specName}`);
      }
      const price = evaluateSpec(spec, args.cost, args.weight);
      // belowCostHint 只是确定性布尔比较，塞进返回 JSON 供人/LLM 参考；
      // kind:'read' 的工具走只读执行路径，不经确认/gate——这里不加任何额外的
      // 「belowCostHint 为 true 时触发确认」逻辑，避免把建议性字段冒充成硬门。
      const belowCostHint = price < args.cost;
      return JSON.stringify({ price, belowCostHint, spec: spec.name });
    },
  };
}
