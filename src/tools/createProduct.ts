import { z } from 'zod';
import type { Tool } from './registry.js';
import type { OperationPreview } from '../confirm/confirm.js';
import type { Product, ProductDraft } from '../domain/product.js';

/**
 * 创建商品（写操作）。
 *
 * 创建不可逆（建成即新实体，撤销需另发一次删除），所以写基线风险恒为 high，和
 * `fulfill_order` 是同一套思路。`loadCurrent:()=>undefined` 让裁决管线拿不到「当前值」，
 * 于是走既有的 fail-closed 分支（定级为 high + 判定为敏感操作），策略再宽松也会被
 * 硬门后置改写成需要二次确认。这里没有为 create 加任何特判，必须人工确认是靠已有机制
 * 自然成立的。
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
        // 只暴露 `initialQuantity`，绝不让 LLM 提供 locationId——店铺真实 location id 是
        // 平台 GID（如 gid://shopify/Location/31），LLM 无从得知，之前让它填曾经杜撰出
        // "MAIN" 占位导致平台整体拒绝。默认库存 location 由适配器确定性解析，LLM 只填数量。
        initialQuantity: z.number().int().nonnegative().optional(),
        // >1 个 variant 时必须提供，且须覆盖顶层 options 的每个选项名——领域层 validateDraft
        // 做真正校验，这里只是让该字段可以从工具调用传进来。
        optionValues: z
          .array(z.object({ optionName: z.string().min(1), value: z.string().min(1) }))
          .optional(),
      }),
    )
    .min(1, 'at least one variant required'),
});

type Args = z.infer<typeof argsSchema>;

export const createProductTool: Tool<Args> = {
  name: 'create_product',
  kind: 'write',
  baseRisk: 'high', // 创造不可逆，写基线恒 high，同 fulfill_order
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
            initialQuantity: {
              type: 'integer',
              minimum: 0,
              description:
                'Optional initial available stock for this variant at the store default location. '
                + 'Do NOT specify a location — the store\'s default location is resolved automatically.',
            },
            optionValues: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  optionName: { type: 'string' },
                  value: { type: 'string' },
                },
                required: ['optionName', 'value'],
                additionalProperties: false,
              },
              description:
                'Required when creating more than one variant: this variant\'s value for each '
                + 'option name declared in the top-level "options" array (e.g. Color=Red). '
                + 'Not needed for a single-variant product.',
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
  // 无当前值可比对 → 走 gate 的 fail-closed 分支，定级 high 且判定为敏感操作，
  // 策略再宽松也会被硬门后置改写成需要二次确认。
  loadCurrent: async () => undefined,
  // 预览：复用 OperationPreview 形态，把「新建 + 不可逆」显式呈现。
  buildPreview: (args): OperationPreview => ({
    action: 'Create product',
    productId: '(new)', // 尚无 id（创造场景无目标 id）
    productTitle: args.title,
    field: 'Create',
    currentValue: '(does not exist)',
    targetValue: `new product: ${args.title} (${args.variants.length} variant(s)) — IRREVERSIBLE`,
  }),
  // undefined（写前，create 还没有 current）→ {entity:'none'}；executed 时（写后
  // Product）→ 关键字段快照。用非 null 的哨兵值，与「改不存在的商品」这种 before:null
  // 的情况区分开，避免混淆。
  buildSnapshot: (v: unknown): Record<string, unknown> =>
    v === undefined || v === null
      ? { entity: 'none' } // 写前：本来就没有此实体（非 null 哨兵）
      : { id: (v as Product).id, title: (v as Product).title, price: (v as Product).price },
  async handler(args, stores) {
    // 确定性映射工具入参 → 领域 ProductDraft（LLM 不碰平台符号）：唯一的形态转换是
    // `initialQuantity` → `inventory:[{quantity}]`（不带 locationId，由适配器解析店铺
    // 默认 location）。省略 initialQuantity → 不预设库存，字段不生成。
    // 其余字段原样透传（用 spread 保持「只带已提供键」语义，避免引入 undefined 键污染 draft）。
    const draft: ProductDraft = {
      ...args,
      variants: args.variants.map((v) => {
        const { initialQuantity, ...rest } = v;
        return initialQuantity !== undefined
          ? { ...rest, inventory: [{ quantity: initialQuantity }] }
          : rest;
      }),
    };
    return stores.product.create(draft);
  },
};
