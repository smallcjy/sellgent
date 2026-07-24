# Mock 实现已删除通知

**日期**: 2026-07-24  
**状态**: ✅ 第一阶段完成  
**原因**: 方案 A 第一阶段 - 删除 Mock，保留 Shopify 作为临时可运行实现

## 已删除内容

### 源码
- `src/mock/` 整个目录
  - `mockProductStore.ts` + `mockProductStore.test.ts`
  - `mockOrderStore.ts` + `mockOrderStore.test.ts`

### 入口文件
- `src/index.ts`：删除 Mock import 和 fallback 逻辑，只支持 Shopify

### 契约测试
- `src/domain/productStore.contract.test.ts`：删除 Mock 测试，只保留 Shopify（临时）
- `src/domain/orderStore.contract.test.ts`：删除 Mock 测试，只保留 Shopify（临时）

### 集成测试（临时删除，v0.6.1 后重写）
以下 11 个集成测试文件已删除，等待用 AliExpress 浏览器实现重写：

1. `src/agent/gate.integration.test.ts`
2. `src/agent/loop.test.ts`
3. `src/agent/rollback.test.ts`
4. `src/agent/session.test.ts`
5. `src/domain/domain.regression.test.ts`
6. `src/kernel/kernel.test.ts`
7. `src/kernel/kernel.trace.test.ts`
8. `src/llm/resilience.integration.test.ts`
9. `src/tools/tools.test.ts`
10. `src/workflow/priceResponse.integration.test.ts`
11. `src/workflow/restock.integration.test.ts`

## 当前状态

- ✅ 项目可运行（需要 `SHOPIFY_SHOP` + `SHOPIFY_ACCESS_TOKEN` 环境变量）
- ✅ 契约测试通过（Shopify 实现）
- ✅ 513 个单元测试可运行
- ⚠️ 无 Mock fallback：缺少 Shopify 凭证会立即退出（不再静默降级）

## 第二阶段计划（v0.6.1 完成后）

**删除 Shopify**：
- `src/platform/shopify/` 整个目录
- `src/platform/writeOutcome.ts` (Shopify 特定)
- `package.json` 中的 `shopify:token` 脚本
- `src/config/config.ts` 中的 Shopify 配置段

**恢复集成测试**：
- 用 AliExpress 浏览器适配器重写上述 11 个集成测试
- 调整测试用例以适配浏览器场景（真实页面交互 vs API stub）
- 恢复测试套件完整性
