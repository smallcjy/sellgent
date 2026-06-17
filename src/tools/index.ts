import { ToolRegistry } from './registry.js';
import { queryProductTool } from './queryProduct.js';
import { updatePriceTool } from './updatePrice.js';
import { updateStockTool } from './updateStock.js';

/** 构建包含 v0.0.1 全部工具的注册表。 */
export function buildRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(queryProductTool);
  registry.register(updatePriceTool);
  registry.register(updateStockTool);
  return registry;
}

export { ToolRegistry } from './registry.js';
export type { Tool, ToolKind } from './registry.js';
