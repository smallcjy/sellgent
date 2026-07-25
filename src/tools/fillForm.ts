/**
 * fill_form - 填写表单字段
 *
 * 通用网页操作工具之一。让 agent 能够向文本框、下拉框等输入控件填入数据。
 */

import { z } from 'zod';
import type { Tool } from './registry.js';
import type { BrowserDriver } from '../platform/browserDriver.js';

const fillFormArgsSchema = z.object({
  fields: z
    .array(
      z.object({
        element_description: z.string().min(1, 'element_description cannot be empty'),
        value: z.string(),
      }),
    )
    .min(1, 'At least one field must be provided'),
});

type FillFormArgs = z.infer<typeof fillFormArgsSchema>;

export interface FillFormDeps {
  browser: BrowserDriver;
}

/**
 * 创建 fill_form 工具。
 *
 * 工具定义遵循「LLM 做大脑不做手」原则（CLAUDE.md 原则 2）：
 * - LLM 决定「填哪些字段、填什么值」（高层决策）
 * - 确定性代码负责元素定位和填写执行（BrowserDriver.find + fill）
 *
 * 设计选择：
 * - 支持批量填写多个字段，减少往返次数
 * - 每个字段失败不中断整体，而是收集错误后一并报告（原则 4: 外部失败降级链）
 */
export function createFillFormTool(deps: FillFormDeps): Tool<FillFormArgs> {
  return {
    name: 'fill_form',
    kind: 'write',
    description: 'Fill one or more form fields on the current page',
    jsonSchema: {
      type: 'object',
      properties: {
        fields: {
          type: 'array',
          description: 'List of form fields to fill',
          items: {
            type: 'object',
            properties: {
              element_description: {
                type: 'string',
                description: 'Semantic description of the form field (e.g., "email input", "password field")',
              },
              value: {
                type: 'string',
                description: 'Value to fill into the field',
              },
            },
            required: ['element_description', 'value'],
          },
          minItems: 1,
        },
      },
      required: ['fields'],
    },
    argsSchema: fillFormArgsSchema,

    async handler(args: FillFormArgs): Promise<string> {
      const results: Array<{ description: string; status: 'success' | 'error'; message: string }> = [];

      // 逐个填写字段，收集结果
      for (const field of args.fields) {
        try {
          // 查找元素
          const elementRef = await deps.browser.find(field.element_description);

          if (!elementRef) {
            results.push({
              description: field.element_description,
              status: 'error',
              message: `Element not found`,
            });
            continue;
          }

          // 执行填写
          await deps.browser.fill(elementRef, field.value);

          results.push({
            description: field.element_description,
            status: 'success',
            message: `Filled: ${elementRef.name || elementRef.role}`,
          });
        } catch (error) {
          results.push({
            description: field.element_description,
            status: 'error',
            message: error instanceof Error ? error.message : 'Unknown error',
          });
        }
      }

      // 统计成功/失败
      const successCount = results.filter((r) => r.status === 'success').length;
      const errorCount = results.filter((r) => r.status === 'error').length;

      // 构建返回消息
      const lines: string[] = [];
      lines.push(`Filled ${successCount}/${args.fields.length} fields successfully`);

      if (errorCount > 0) {
        lines.push('\nErrors:');
        results
          .filter((r) => r.status === 'error')
          .forEach((r) => {
            lines.push(`- ${r.description}: ${r.message}`);
          });
      }

      // 如果所有字段都失败，抛出错误
      if (successCount === 0) {
        throw new Error(lines.join('\n'));
      }

      return lines.join('\n');
    },
  };
}
