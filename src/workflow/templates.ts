import type { WorkflowTemplate } from './types.js';

/**
 * 内置工作流模板数据表。
 *
 * 只放数据，不放类型定义（见 types.ts）。新增模板只需往这个 Record 加一条 key，
 * 不需要改 types.ts、不需要改任何既有代码。
 */
export const TEMPLATES: Record<string, WorkflowTemplate> = {
  restock_for_promotion: {
    id: 'restock_for_promotion',
    name: 'Restock for promotion',
    triggerParams: [
      { name: 'filter', description: 'Which products to restock (e.g. stock below 10).' },
      { name: 'targetStock', description: 'The absolute target stock to restock each candidate to.' },
    ],
    steps: [
      { purpose: 'Find candidate products by the given filter', tool: 'find_products' },
      { purpose: 'For each candidate, set stock to the target (absolute); each write goes through confirmation', tool: 'update_stock' },
    ],
    constraints: [
      'Filter candidates first; never issue writes before you have the candidate list.',
      'Restock each candidate one by one — every update_stock goes through its own confirmation gate.',
    ],
    redFlags: [
      'Setting stock to 0 (or below current) will be flagged by the system as a red-line and forced to manual double-confirmation.',
    ],
  },
  competitor_price_response: {
    id: 'competitor_price_response',
    name: 'Competitor price response',
    triggerParams: [
      { name: 'competitorPrice', description: 'The competitor price given by the user (e.g. 39).' },
      { name: 'filter', description: 'Which products to respond on (e.g. a specific SKU or a filter).' },
    ],
    steps: [
      { purpose: 'Find candidate products by the given filter', tool: 'find_products' },
      { purpose: 'For each candidate, compute the capped response price', tool: 'compute_response_price' },
      { purpose: 'For each candidate, set price to the computed response price; each write goes through confirmation', tool: 'update_price' },
      { purpose: 'Show the current stock snapshot of the affected products for reference', tool: 'assess_stock_impact' },
      { purpose: 'Assess which unfulfilled orders contain the repriced products, for reference only', tool: 'assess_order_impact' },
    ],
    constraints: [
      'Compute the response price before issuing any update_price.',
      'A price drop that exceeds the system hard-gate threshold will be forced to manual double-confirmation, regardless of the computed cap.',
    ],
    redFlags: [
      'The response price is capped so it never drops more than the configured cap; but the system hard-gate is an independent red line — a steeper drop is still blocked.',
      'The order-side impact is shown for reference only; the system will NOT automatically cancel or adjust any affected order — how to handle them is decided by a human.',
    ],
  },
};
