import { ToolRegistry } from './registry.js';
import { queryProductTool } from './queryProduct.js';
import { updatePriceTool } from './updatePrice.js';
import { updateStockTool } from './updateStock.js';
import { listProductsTool } from './listProducts.js';
import { findProductsTool } from '../domain/intent/findProducts.js';
import { findOrdersTool } from '../domain/intent/orderIntent.js';
import { queryOrderTool } from './queryOrder.js';
import { listOrdersTool } from './listOrders.js';
import { fulfillOrderTool } from './fulfillOrder.js';

/** 构建包含 v0.0.1 全部工具 + v0.2.2 批量读 + v0.3.1 领域筛选 + v0.3.2 订单工具的注册表。 */
export function buildRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(queryProductTool);
  registry.register(updatePriceTool);
  registry.register(updateStockTool);
  registry.register(listProductsTool); // v0.2.2：批量 / 全量查询（kind:read）
  registry.register(findProductsTool); // v0.3.1：领域筛选 + 候选规划（kind:read，零写能力）
  registry.register(queryOrderTool); // v0.3.2：单笔订单查询（kind:read）
  registry.register(listOrdersTool); // v0.3.2：列订单 + 状态 / 时间过滤（kind:read）
  registry.register(fulfillOrderTool); // v0.3.2：履约订单（kind:write，baseRisk:high，MOAT 守护）
  registry.register(findOrdersTool); // v0.3.2：领域筛选订单 + 履约候选规划（kind:read，零写能力）
  return registry;
}

export { ToolRegistry } from './registry.js';
export type { Tool, ToolKind } from './registry.js';
