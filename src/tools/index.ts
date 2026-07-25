/**
 * 工具注册表构建 —— 重构为通用网页操作工具。
 *
 * v0.7.0：从电商特定工具迁移到通用网页操作工具。
 * 当前状态：空注册表，等待新工具实现。
 */

import { ToolRegistry } from './registry.js';

/**
 * 构建工具注册表。
 *
 * 当前返回空注册表（过渡期）。
 * v0.7.0 将添加：
 * - navigate_to
 * - fill_form
 * - click_element
 * - extract_data
 * - wait_for
 */
export function buildRegistry(): ToolRegistry {
  const registry = new ToolRegistry();

  // TODO(v0.7.0): 注册通用网页操作工具
  // registry.register(navigateToTool);
  // registry.register(fillFormTool);
  // registry.register(clickElementTool);
  // registry.register(extractDataTool);
  // registry.register(waitForTool);

  return registry;
}

export { ToolRegistry } from './registry.js';
export type { Tool, ToolKind } from './registry.js';
