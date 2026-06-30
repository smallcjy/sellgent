import { ToolRegistry } from './registry.js';
import { queryProductTool } from './queryProduct.js';
import { updatePriceTool } from './updatePrice.js';
import { updateStockTool } from './updateStock.js';
import { listProductsTool } from './listProducts.js';
import { findProductsTool } from '../domain/intent/findProducts.js';

/** 构建包含 v0.0.1 全部工具 + v0.2.2 批量读 + v0.3.1 领域筛选工具的注册表。 */
export function buildRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(queryProductTool);
  registry.register(updatePriceTool);
  registry.register(updateStockTool);
  registry.register(listProductsTool); // v0.2.2：批量 / 全量查询（kind:read）
  registry.register(findProductsTool); // v0.3.1：领域筛选 + 候选规划（kind:read，零写能力）
  return registry;
}

export { ToolRegistry } from './registry.js';
export type { Tool, ToolKind } from './registry.js';
