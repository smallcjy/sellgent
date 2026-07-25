/**
 * 入口文件 —— 重构中
 *
 * ⚠️ 当前状态：不可运行
 * 原因：产品重定位，从"电商运营 agent"转向"网页操作 agent"
 *
 * 等待 v0.7.0 完成以下工作：
 * 1. 实现 BrowserDriver
 * 2. 重构 kernel 装配逻辑
 * 3. 实现新的工具集
 *
 * 详见：REFACTOR_TODO.md
 */

import { loadConfig } from './config/config.js';

async function main(): Promise<void> {
  console.error('⚠️  Application is being refactored.');
  console.error('');
  console.error('Product repositioning: E-commerce Agent → Web Operator Agent');
  console.error('');
  console.error('The codebase is in transition. See REFACTOR_TODO.md for details.');
  console.error('');
  console.error('Expected completion: v0.7.0');

  process.exit(1);
}

main().catch((err) => {
  console.error('Startup failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
