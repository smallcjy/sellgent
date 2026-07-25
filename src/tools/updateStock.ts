/**
 * 临时存根：updateStock 工具定义。
 *
 * 用于让 rollback.ts 能编译通过。
 * 将在 v0.7.0 重构为通用网页操作工具。
 *
 * ⚠️ DO NOT USE - 仅用于类型检查
 */

import { z } from 'zod';
import type { Tool } from './registry.js';

/**
 * @deprecated 将在 v0.7.0 移除，替换为通用的 fill_form / click_element 工具
 */
export const updateStockTool: Tool<any> = {
  name: 'update_stock',
  description: '[DEPRECATED] Update product stock',
  jsonSchema: {
    type: 'object',
    properties: {
      productId: { type: 'string' },
      mode: { type: 'string', enum: ['absolute', 'delta'] },
      value: { type: 'number' },
    },
    required: ['productId', 'mode', 'value'],
  },
  argsSchema: z.object({
    productId: z.string(),
    mode: z.enum(['absolute', 'delta']),
    value: z.number(),
  }),
  kind: 'write',
  baseRisk: 'medium',
  handler: async () => {
    throw new Error('updateStock removed. See REFACTOR_TODO.md');
  },
};
