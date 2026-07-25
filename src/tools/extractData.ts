/**
 * extract_data - 从页面提取结构化数据
 *
 * 通用网页操作工具之一。让 agent 能够从当前页面提取所需的数据。
 */

import { z } from 'zod';
import type { Tool } from './registry.js';
import type { BrowserDriver, ExtractionSchema } from '../platform/browserDriver.js';

const extractDataArgsSchema = z.object({
  fields: z
    .array(
      z.object({
        name: z.string().min(1, 'field name cannot be empty'),
        selector: z.string().min(1, 'selector cannot be empty'),
        type: z.enum(['text', 'number', 'boolean', 'array']),
        required: z.boolean().optional(),
      }),
    )
    .min(1, 'At least one field must be provided'),
});

type ExtractDataArgs = z.infer<typeof extractDataArgsSchema>;

export interface ExtractDataDeps {
  browser: BrowserDriver;
}

/**
 * 创建 extract_data 工具。
 *
 * 工具定义遵循「LLM 做大脑不做手」原则（CLAUDE.md 原则 2）：
 * - LLM 决定「提取哪些字段、用什么选择器」（数据需求定义）
 * - 确定性代码执行提取和类型转换（BrowserDriver.extract）
 */
export function createExtractDataTool(deps: ExtractDataDeps): Tool<ExtractDataArgs> {
  return {
    name: 'extract_data',
    kind: 'read',
    description: 'Extract structured data from the current page',
    jsonSchema: {
      type: 'object',
      properties: {
        fields: {
          type: 'array',
          description: 'List of fields to extract from the page',
          items: {
            type: 'object',
            properties: {
              name: {
                type: 'string',
                description: 'Name of the field',
              },
              selector: {
                type: 'string',
                description: 'CSS selector to locate the element(s)',
              },
              type: {
                type: 'string',
                enum: ['text', 'number', 'boolean', 'array'],
                description: 'Data type of the field',
              },
              required: {
                type: 'boolean',
                description: 'Whether this field is required (default: false)',
              },
            },
            required: ['name', 'selector', 'type'],
          },
          minItems: 1,
        },
      },
      required: ['fields'],
    },
    argsSchema: extractDataArgsSchema,

    async handler(args: ExtractDataArgs): Promise<string> {
      // 构建 ExtractionSchema（类型已由 zod 保证）
      const schema: ExtractionSchema = {
        fields: args.fields,
      };

      // 执行提取
      const data = await deps.browser.extract(schema);

      // 格式化返回结果为 JSON
      return JSON.stringify(data, null, 2);
    },
  };
}
