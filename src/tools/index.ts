/**
 * 工具注册表构建 —— 通用网页操作工具。
 *
 * v0.7.0：从电商特定工具迁移到通用网页操作工具。
 */

import { ToolRegistry } from './registry.js';
import type { BrowserDriver } from '../platform/browserDriver.js';
import { createNavigateTool } from './navigate.js';
import { createClickElementTool } from './clickElement.js';
import { createFillFormTool } from './fillForm.js';
import { createExtractDataTool } from './extractData.js';
import { createWaitForTool } from './waitFor.js';

export interface BuildRegistryDeps {
  browser: BrowserDriver;
}

/**
 * 构建工具注册表。
 *
 * v0.7.0 M1：注册通用网页操作工具。
 * 所有工具依赖 BrowserDriver 抽象，不依赖具体实现。
 */
export function buildRegistry(deps: BuildRegistryDeps): ToolRegistry {
  const registry = new ToolRegistry();

  // 注册通用网页操作工具
  registry.register(createNavigateTool({ browser: deps.browser }));
  registry.register(createClickElementTool({ browser: deps.browser }));
  registry.register(createFillFormTool({ browser: deps.browser }));
  registry.register(createExtractDataTool({ browser: deps.browser }));
  registry.register(createWaitForTool({ browser: deps.browser }));

  return registry;
}

export { ToolRegistry } from './registry.js';
export type { Tool, ToolKind } from './registry.js';
