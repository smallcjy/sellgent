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
import { createProductTool } from './createProduct.js';
import { getWorkflowTemplateTool } from '../workflow/getWorkflowTemplate.js';
import { makeComputeResponsePriceTool } from '../workflow/computeResponsePrice.js';
import { assessStockImpactTool } from '../workflow/assessStockImpact.js';
import { assessOrderImpactTool } from '../workflow/assessOrderImpact.js';

/**
 * 构建包含 v0.0.1 全部工具 + v0.2.2 批量读 + v0.3.1 领域筛选 + v0.3.2 订单工具 +
 * v0.3.3 工作流模板层工具的注册表。
 *
 * responsePriceDropCapPct：compute_response_price 的默认封顶跌幅比例（v0.3.3 §4.3），
 * 与 gate 硬门阈值物理独立——两条独立生效的红线，谁更严按谁（不变量 3）。
 */
export function buildRegistry(responsePriceDropCapPct: number): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(queryProductTool);
  registry.register(updatePriceTool);
  registry.register(updateStockTool);
  registry.register(listProductsTool); // v0.2.2：批量 / 全量查询（kind:read）
  registry.register(findProductsTool); // v0.3.1：领域筛选 + 候选规划（kind:read，零写能力）
  registry.register(queryOrderTool); // v0.3.2：单笔订单查询（kind:read）
  registry.register(listOrdersTool); // v0.3.2：列订单 + 状态 / 时间过滤（kind:read）
  registry.register(fulfillOrderTool); // v0.3.2：履约订单（kind:write，baseRisk:high，MOAT 守护）
  registry.register(createProductTool); // v0.5.1：创建商品（kind:write，baseRisk:high，MOAT 守护）
  registry.register(findOrdersTool); // v0.3.2：领域筛选订单 + 履约候选规划（kind:read，零写能力）
  registry.register(getWorkflowTemplateTool); // v0.3.3：模板查表（kind:read，零写能力）
  registry.register(makeComputeResponsePriceTool(responsePriceDropCapPct)); // v0.3.3：封顶算术（kind:read）
  registry.register(assessStockImpactTool); // v0.3.3：商品域内库存快照（kind:read）
  registry.register(assessOrderImpactTool); // v0.4.0：跨域受影响未履约订单清单（kind:read，只读两域零写）
  return registry;
}

export { ToolRegistry } from './registry.js';
export type { Tool, ToolKind } from './registry.js';
