import { z } from 'zod';
import type { Tool } from './registry.js';
import type { OperationPreview } from '../confirm/confirm.js';
import type { Product, ProductDraft } from '../domain/product.js';

/**
 * 创建商品（写操作，MOAT 守护，v0.5.1 新增，实现计划 §4.3）。
 *
 * 创造不可逆（建成即新实体，撤销需另发删除），故写基线风险恒 high（最危险假设兜底，
 * 同 `fulfill_order` 范式）。`loadCurrent:()=>undefined` 让裁决管线拿不到「商品 current」，
 * 走 gate.ts 既有 fail-closed 分支（classifyRisk→high + isSensitive→true），
 * 策略再宽松也被硬门后置改写 double_confirm（不变量 1，NF-1.1）。
 * 不在 gate.ts 加任何 create 特判——必人工确认靠已验证过的既有机制天然成立。
 */

const argsSchema = z.object({
  title: z.string().min(1, 'title must not be empty'),
  description: z.string().optional(),
  productType: z.string().optional(),
  tags: z.array(z.string()).optional(),
  options: z.array(z.string()).optional(),
  images: z.array(z.string()).optional(),
  variants: z
    .array(
      z.object({
        sku: z.string().optional(),
        price: z.number().nonnegative('price must be >= 0'),
        weightKg: z.number().nonnegative().optional(),
        hsCode: z.string().optional(),
        countryOfOrigin: z.string().optional(),
        inventory: z
          .array(z.object({ locationId: z.string().min(1), quantity: z.number().int() }))
          .optional(),
      }),
    )
    .min(1, 'at least one variant required'),
});

type Args = z.infer<typeof argsSchema>;

export const createProductTool: Tool<Args> = {
  name: 'create_product',
  kind: 'write',
  baseRisk: 'high', // 创造不可逆，写基线恒 high（最危险假设兜底，同 fulfill_order）
  description:
    'Create a new product on the store from the given structured fields. '
    + 'IRREVERSIBLE by default: a created product is a new live entity; undoing means a separate '
    + 'delete operation. Requires explicit user confirmation.',
  argsSchema,
  jsonSchema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'Product title (required, non-empty)' },
      description: { type: 'string', description: 'Optional product description' },
      productType: { type: 'string', description: 'Optional product type/category' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags' },
      options: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional option names, e.g. ["Color","Size"]',
      },
      images: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional image URL references',
      },
      variants: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          properties: {
            sku: { type: 'string', description: 'Optional SKU' },
            price: { type: 'number', description: 'Variant price, must be >= 0' },
            weightKg: { type: 'number', description: 'Optional weight in kg' },
            hsCode: { type: 'string', description: 'Optional customs HS code (stored as-is)' },
            countryOfOrigin: {
              type: 'string',
              description: 'Optional country-of-origin code (stored as-is)',
            },
            inventory: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  locationId: { type: 'string' },
                  quantity: { type: 'integer' },
                },
                required: ['locationId', 'quantity'],
                additionalProperties: false,
              },
              description: 'Optional initial inventory per location',
            },
          },
          required: ['price'],
          additionalProperties: false,
        },
        description: 'At least one variant is required',
      },
    },
    required: ['title', 'variants'],
    additionalProperties: false,
  },
  // ★ 无「当前值」→ gate fail-closed：classifyRisk→high（gate.ts:64）+ isSensitive→true（gate.ts:95）
  //   → 策略再宽松也被硬门后置改写 double_confirm（gate.ts:146）。必人工确认（NF-1.1）。
  loadCurrent: async () => undefined,
  // 预览：复用 OperationPreview 形态，把「新建 + 不可逆」显式呈现（NF-7.1）。
  buildPreview: (args): OperationPreview => ({
    action: 'Create product',
    productId: '(new)', // 尚无 id（创造场景无目标 id）
    productTitle: args.title,
    field: 'Create',
    currentValue: '(does not exist)',
    targetValue: `new product: ${args.title} (${args.variants.length} variant(s)) — IRREVERSIBLE`,
  }),
  // ★ 无 before 可区分标记（NF-1.2）：undefined（写前，create 无 current）→ {entity:'none'}；
  //   executed 时（写后 Product）→ 关键字段快照。与「改不存在商品」的 before:null 结构可区分。
  buildSnapshot: (v: unknown): Record<string, unknown> =>
    v === undefined || v === null
      ? { entity: 'none' } // 写前：本来就没有此实体（非 null 哨兵）
      : { id: (v as Product).id, title: (v as Product).title, price: (v as Product).price },
  async handler(args, stores) {
    return stores.product.create(args as ProductDraft);
  },
};
