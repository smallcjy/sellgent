/**
 * navigate_to - 导航到指定 URL
 *
 * 通用网页操作工具之一。让 agent 能够打开任意网页。
 */

import { z } from 'zod';
import type { Tool } from './registry.js';
import type { BrowserDriver } from '../platform/browserDriver.js';

const navigateArgsSchema = z.object({
  url: z.string().url('Invalid URL format'),
});

type NavigateArgs = z.infer<typeof navigateArgsSchema>;

export interface NavigateDeps {
  browser: BrowserDriver;
}

/**
 * 创建 navigate_to 工具。
 *
 * 工具定义遵循「LLM 做大脑不做手」原则（CLAUDE.md 原则 2）：
 * - LLM 决定「去哪个页面」（高层决策）
 * - 确定性代码执行导航（BrowserDriver.navigate）
 */
export function createNavigateTool(deps: NavigateDeps): Tool<NavigateArgs> {
  return {
    name: 'navigate_to',
    kind: 'read',
    description: 'Navigate to a URL to start working on a web page',
    jsonSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'The URL to navigate to (must be a valid http/https URL)',
        },
      },
      required: ['url'],
    },
    argsSchema: navigateArgsSchema,

    async handler(args: NavigateArgs): Promise<string> {
      // URL 协议校验
      const parsedUrl = new URL(args.url);
      if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
        throw new Error(`Unsupported protocol: ${parsedUrl.protocol}. Only http and https are supported.`);
      }

      // 执行导航
      await deps.browser.navigate(args.url);

      // 返回简洁的成功消息
      return `Navigated to ${args.url}`;
    },
  };
}
