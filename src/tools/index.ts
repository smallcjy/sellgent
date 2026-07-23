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
import { makeComputeListingPriceTool } from './computeListingPrice.js';
import type { PricingSpec } from '../constraint/types.js';

/**
 * 构建含全部工具的注册表。
 *
 * responsePriceDropCapPct：compute_response_price 的默认封顶跌幅比例，与 gate 硬门阈值
 * 物理独立——两条独立生效的红线，谁更严按谁。
 * pricingSpecs：声明式约束层装配期加载好的定价 spec 集合，经工厂闭包捕获注入
 * compute_listing_price，不进 KernelDeps/StoreBundle（spec 非平台契约）。
 */
export function buildRegistry(
  responsePriceDropCapPct: number,
  pricingSpecs: PricingSpec[],
): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(queryProductTool);
  registry.register(updatePriceTool);
  registry.register(updateStockTool);
  registry.register(listProductsTool); // 批量 / 全量查询（kind:read）
  registry.register(findProductsTool); // 领域筛选 + 候选规划（kind:read，零写能力）
  registry.register(queryOrderTool); // 单笔订单查询（kind:read）
  registry.register(listOrdersTool); // 列订单 + 状态 / 时间过滤（kind:read）
  registry.register(fulfillOrderTool); // 履约订单（kind:write，baseRisk:high）
  registry.register(createProductTool); // 创建商品（kind:write，baseRisk:high）
  registry.register(findOrdersTool); // 领域筛选订单 + 履约候选规划（kind:read，零写能力）
  registry.register(getWorkflowTemplateTool); // 模板查表（kind:read，零写能力）
  registry.register(makeComputeResponsePriceTool(responsePriceDropCapPct)); // 封顶算术（kind:read）
  registry.register(assessStockImpactTool); // 商品域内库存快照（kind:read）
  registry.register(assessOrderImpactTool); // 跨域受影响未履约订单清单（kind:read，只读两域零写）
  registry.register(makeComputeListingPriceTool(pricingSpecs)); // 声明式约束层算价（kind:read，LLM 只选不算）
  return registry;
}

export { ToolRegistry } from './registry.js';
export type { Tool, ToolKind } from './registry.js';
