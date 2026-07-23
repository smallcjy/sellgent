import { z } from 'zod';
import type { PricingSpec } from './types.js';

/**
 * 声明式约束层的唯一校验入口。
 *
 * 为什么用 zod 而不是手写校验：z.number() 从类型系统层面就切断了字符串/表达式
 * 混进数值字段的通路——不存在 eval/new Function/表达式解析，spec 文件里出现的
 * 任何东西只能是「数据」，天然满足「数据非代码」红线（见模块顶部约束层设计）。
 *
 * 为什么 .strict()：spec 文件是外部可编辑输入，未声明键放行等于给攻击面开后门
 * （比如塞一个未来才会被信任消费的 configUrl）。严格到「多一个字段就整份拒绝」。
 */

// 单档分区：.strict() 拒绝未声明键；数值边界用 zod 原生约束表达单字段规则。
const boundedTierSchema = z
  .object({
    minWeight: z.number({ invalid_type_error: 'tier.minWeight must be a number' }).nonnegative(
      'tier.minWeight must be >= 0',
    ),
    // maxWeight 允许 +Infinity 作为最后一档的开口上界，故不用 .finite()。
    maxWeight: z.number({ invalid_type_error: 'tier.maxWeight must be a number' }).positive(
      'tier.maxWeight must be > 0',
    ),
    markupRate: z.number({ invalid_type_error: 'tier.markupRate must be a number' }).nonnegative(
      'tier.markupRate must be >= 0',
    ),
  })
  .strict();

// 顶层 spec：kind 锁字面量，未来若扩展新形状需新增字面量分支而非放宽为 string。
const pricingSpecSchema = z
  .object({
    kind: z.literal('weight_tier_markup', {
      invalid_type_error: 'kind must be the literal "weight_tier_markup"',
    }),
    name: z.string().min(1, 'name must be a non-empty string'),
    appliesTo: z.string().min(1, 'appliesTo must be a non-empty string'),
    tiers: z
      .array(boundedTierSchema, { invalid_type_error: 'tiers must be an array' })
      .min(1, 'tiers must contain at least one entry'),
    cap: z.number().positive('cap must be > 0').optional(),
    floor: z.number().nonnegative('floor must be >= 0').optional(),
  })
  .strict()
  .superRefine((spec, ctx) => {
    // 跨字段规则 zod 单字段校验管不了，统一在这里做：
    // 1) 每档区间非空（minWeight < maxWeight）；
    // 2) 按 minWeight 排序后相邻档不重叠；
    // 3) cap/floor 同时存在时 cap 不能低于 floor。
    const sorted = [...spec.tiers]
      .map((tier, index) => ({ tier, index }))
      .sort((a, b) => a.tier.minWeight - b.tier.minWeight);

    for (const { tier, index } of sorted) {
      if (tier.minWeight >= tier.maxWeight) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `tiers[${index}] is an empty/inverted interval: minWeight (${tier.minWeight}) >= maxWeight (${tier.maxWeight})`,
          path: ['tiers', index],
        });
      }
    }

    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1]!;
      const curr = sorted[i]!;
      if (curr.tier.minWeight < prev.tier.maxWeight) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `tiers[${prev.index}] and tiers[${curr.index}] overlap: [${prev.tier.minWeight}, ${prev.tier.maxWeight}) intersects [${curr.tier.minWeight}, ${curr.tier.maxWeight})`,
          path: ['tiers'],
        });
      }
    }

    if (spec.cap !== undefined && spec.floor !== undefined && spec.cap < spec.floor) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `cap (${spec.cap}) must not be less than floor (${spec.floor})`,
        path: ['cap'],
      });
    }
  });

/**
 * 校验并解析一份定价 spec 的原始数据。
 *
 * 返回值不含 sourcePath——sourcePath 是加载器读文件时才知道的字段，不属于用户
 * 可写的 schema 内容，由调用方 `{...parsePricingSpec(raw), sourcePath: path}` 拼接。
 */
export function parsePricingSpec(raw: unknown): Omit<PricingSpec, 'sourcePath'> {
  const result = pricingSpecSchema.safeParse(raw);
  if (!result.success) {
    // 部分 zod issue（如 invalid_literal）不支持自定义 message 覆盖，
    // 因此这里统一把字段路径前缀拼进去，保证定位信息不会丢在笼统的默认文案里。
    const detail = result.error.issues
      .map((issue) => {
        const location = issue.path.join('.');
        return location ? `${location}: ${issue.message}` : issue.message;
      })
      .join('; ');
    throw new Error(`invalid pricing spec: ${detail}`);
  }
  return result.data;
}
