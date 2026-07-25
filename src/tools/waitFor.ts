/**
 * wait_for - 等待页面状态变化
 *
 * 通用网页操作工具之一。让 agent 能够等待特定元素出现、消失，或等待固定时间。
 */

import { z } from 'zod';
import type { Tool } from './registry.js';
import type { BrowserDriver } from '../platform/browserDriver.js';

const waitForArgsSchema = z.object({
  condition: z.discriminatedUnion('type', [
    z.object({
      type: z.literal('element_visible'),
      element_description: z.string().min(1),
    }),
    z.object({
      type: z.literal('element_hidden'),
      element_description: z.string().min(1),
    }),
    z.object({
      type: z.literal('time'),
      seconds: z.number().min(0).max(60),
    }),
  ]),
  timeout_seconds: z.number().min(1).max(60).optional(),
});

type WaitForArgs = z.infer<typeof waitForArgsSchema>;

export interface WaitForDeps {
  browser: BrowserDriver;
}

/**
 * 创建 wait_for 工具。
 *
 * 工具定义遵循「LLM 做大脑不做手」原则（CLAUDE.md 原则 2）：
 * - LLM 决定「等什么条件」（高层决策）
 * - 确定性代码执行等待逻辑
 *
 * 当前实现（v0.7.0 M1）：
 * - element_visible: 简化为单次检查（未实现轮询）
 * - element_hidden: 简化为单次检查（未实现轮询）
 * - time: 使用 setTimeout
 */
export function createWaitForTool(deps: WaitForDeps): Tool<WaitForArgs> {
  return {
    name: 'wait_for',
    kind: 'read',
    description: 'Wait for a page condition (element appears/disappears) or a fixed time',
    jsonSchema: {
      type: 'object',
      properties: {
        condition: {
          type: 'object',
          description: 'Condition to wait for',
          oneOf: [
            {
              type: 'object',
              properties: {
                type: { type: 'string', enum: ['element_visible'] },
                element_description: { type: 'string' },
              },
              required: ['type', 'element_description'],
            },
            {
              type: 'object',
              properties: {
                type: { type: 'string', enum: ['element_hidden'] },
                element_description: { type: 'string' },
              },
              required: ['type', 'element_description'],
            },
            {
              type: 'object',
              properties: {
                type: { type: 'string', enum: ['time'] },
                seconds: { type: 'number', minimum: 0, maximum: 60 },
              },
              required: ['type', 'seconds'],
            },
          ],
        },
        timeout_seconds: {
          type: 'number',
          description: 'Maximum time to wait (default: 30 seconds)',
          minimum: 1,
          maximum: 60,
        },
      },
      required: ['condition'],
    },
    argsSchema: waitForArgsSchema,

    async handler(args: WaitForArgs): Promise<string> {
      const condition = args.condition;

      if (condition.type === 'time') {
        // 固定时间等待
        await new Promise((resolve) => setTimeout(resolve, condition.seconds * 1000));
        return `Waited for ${condition.seconds} seconds`;
      }

      if (condition.type === 'element_visible') {
        // 等待元素可见（简化版：单次检查）
        const elementRef = await deps.browser.find(condition.element_description);

        if (!elementRef) {
          throw new Error(`Element "${condition.element_description}" not found (not visible)`);
        }

        return `Element "${condition.element_description}" is visible`;
      }

      if (condition.type === 'element_hidden') {
        // 等待元素隐藏（简化版：单次检查）
        const elementRef = await deps.browser.find(condition.element_description);

        if (elementRef) {
          throw new Error(
            `Element "${condition.element_description}" is still visible (expected hidden)`,
          );
        }

        return `Element "${condition.element_description}" is hidden`;
      }

      // TypeScript 应该通过 discriminated union 推断这里不可达
      throw new Error(`Unknown condition type: ${(condition as any).type}`);
    },
  };
}
