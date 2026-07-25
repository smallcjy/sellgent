/**
 * 工具注册表构建 —— 通用网页操作工具。
 *
 * v0.7.0：从电商特定工具迁移到通用网页操作工具。
 */

import { ToolRegistry } from './registry.js';
import { navigateTool } from './navigate.js';
import { clickElementTool } from './clickElement.js';
import { fillFieldTool } from './fillField.js';

/**
 * 构建工具注册表。
 *
 * v0.7.0 CP4：注册通用网页操作工具（直接导出，不用工厂）。
 */
export function buildRegistry(): ToolRegistry {
  const registry = new ToolRegistry();

  // 注册通用网页操作工具
  registry.register(navigateTool);
  registry.register(clickElementTool);
  registry.register(fillFieldTool);

  return registry;
}

export { ToolRegistry } from './registry.js';
export type { Tool, ToolKind } from './registry.js';
