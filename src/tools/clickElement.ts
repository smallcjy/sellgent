/**
 * click_element - 点击页面元素
 *
 * 通用网页操作工具之一。让 agent 能够点击按钮、链接等可交互元素。
 */

import { z } from 'zod';
import type { Tool } from './registry.js';
import type { BrowserDriver } from '../platform/browserDriver.js';

const clickElementArgsSchema = z.object({
  element_description: z.string().min(1, 'element_description cannot be empty'),
});

type ClickElementArgs = z.infer<typeof clickElementArgsSchema>;

export interface ClickElementDeps {
  browser: BrowserDriver;
}

/**
 * 创建 click_element 工具。
 *
 * 工具定义遵循「LLM 做大脑不做手」原则（CLAUDE.md 原则 2）：
 * - LLM 决定「点击哪个元素」（语义层描述，如 "submit button"）
 * - 确定性代码负责元素定位和点击执行（BrowserDriver.find + click）
 */
export function createClickElementTool(deps: ClickElementDeps): Tool<ClickElementArgs> {
  return {
    name: 'click_element',
    kind: 'write',
    description: 'Click an element on the current page (button, link, etc.)',
    jsonSchema: {
      type: 'object',
      properties: {
        element_description: {
          type: 'string',
          description:
            'Semantic description of the element to click (e.g., "submit button", "login link"). The system will locate the element based on this description.',
        },
      },
      required: ['element_description'],
    },
    argsSchema: clickElementArgsSchema,

    async handler(args: ClickElementArgs): Promise<string> {
      // 查找元素
      const elementRef = await deps.browser.find(args.element_description);

      if (!elementRef) {
        throw new Error(
          `Could not find element matching "${args.element_description}". Please check the page state or try a different description.`,
        );
      }

      // 执行点击
      await deps.browser.click(elementRef);

      // 返回简洁的成功消息
      return `Clicked element: ${elementRef.name || elementRef.role}`;
    },
  };
}
