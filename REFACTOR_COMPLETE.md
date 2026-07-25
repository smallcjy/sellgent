# 产品重定位重构完成报告

**日期**: 2026-07-25  
**状态**: Phase 1 完成（清理 + 类型层重构）

---

## 已完成的工作

### 1. 产品定位文档更新

✅ **CLAUDE.md 完全重写**
- 产品定位：从"电商运营 Agent" → "Web Operator Agent"
- 核心价值：通用网页操作 + Skill 系统 + 人机协作
- 六大设计原则更新，聚焦网页操作场景
- 架构图重新设计：BrowserDriver 替代 ProductStore
- 产品演进路线：v0.6.x（当前）→ v0.7.0（Skill 系统）→ v0.8.0（交互式构建器）

### 2. 代码清理（已删除）

✅ **电商领域模型** - 完全删除
- `src/domain/productStore.ts`（旧版本）
- `src/domain/orderStore.ts`（旧版本）
- `src/domain/product.ts`
- `src/domain/order.ts`（旧版本）
- `src/domain/intent/` 目录

✅ **平台特定代码** - 完全删除
- `src/platform/shopify/`（除 token.ts 存根外）
  - `adapter.ts`
  - `orderAdapter.ts`
  - `reconcileWiring.ts`
  - 所有 Shopify GraphQL 相关代码

✅ **电商工具** - 完全删除
- `src/tools/createProduct.ts`
- `src/tools/updatePrice.ts`（旧版本）
- `src/tools/updateStock.ts`（旧版本）
- `src/tools/queryProduct.ts`
- `src/tools/queryOrder.ts`
- `src/tools/listProducts.ts`
- `src/tools/listOrders.ts`
- `src/tools/fulfillOrder.ts`

✅ **电商工作流** - 完全删除
- `src/workflow/` 整个目录
  - `assessOrderImpact.ts`
  - `assessStockImpact.ts`
  - `computeResponsePrice.ts`
  - `getWorkflowTemplate.ts`
  - `templates.ts`

✅ **旧文档归档**
- `doc/specs/version_specs/v0.*.md` → `doc/archive/version_specs_old_ecommerce/`

### 3. 新的核心抽象（已创建）

✅ **PageContext** (`src/domain/pageContext.ts`)
- 替代 `Product` 的通用页面上下文类型
- 包含临时兼容层（`Product` 类型定义 + 转换函数）
- 支持任意场景的状态追踪（不限于电商）

✅ **BrowserDriver** (`src/platform/browserDriver.ts`)
- 替代 `ProductStore`/`OrderStore` 的通用浏览器操作契约
- 定义：navigate, snapshot, find, click, fill, eval, extract, close
- 包含类型定义：PageSnapshot, ElementRef, ExtractionSchema, BrowserOperationResult

✅ **临时存根**（让现有代码能编译）
- `src/domain/productStore.ts` - ProductStore 接口存根（标记 @deprecated）
- `src/domain/orderStore.ts` - OrderStore 接口存根（标记 @deprecated）
- `src/domain/order.ts` - Order 类型存根
- `src/platform/writeOutcome.ts` - UnknownWriteError 存根
- `src/platform/shopify/token.ts` - fetchShopifyToken 存根
- `src/tools/updatePrice.ts` - updatePriceTool 存根
- `src/tools/updateStock.ts` - updateStockTool 存根

### 4. 代码修复（类型检查通过）

✅ **导入路径修复**
- `src/agent/gate.ts` - 使用 `pageContext.ts` 而非 `product.ts`
- `src/agent/loop.ts` - 使用 `pageContext.ts` 而非 `product.ts`
- `src/agent/rollback.ts` - 使用 `pageContext.ts` 而非 `product.ts`

✅ **类型修复**
- `src/agent/rollback.ts` - 修复 `OperationResult<Product>` 的数据提取
- `src/config/config.ts` - 修复 browser.engine 类型（支持 'chromium' 映射到 'chrome'）
- `src/tools/updatePrice.ts` / `updateStock.ts` - 使用正确的 Tool 接口格式

✅ **测试文件处理**
- `src/agent/gate.test.ts` → `gate.test.ts.disabled`（等待重构）
- `src/agent/fulfillGate.integration.test.ts` - 已删除

✅ **工具注册表清理**
- `src/tools/index.ts` - 移除所有电商工具注册，返回空注册表（等待 v0.7.0 新工具）

✅ **入口文件标记**
- `src/index.ts` - 标记为"重构中"，显示友好错误信息

### 5. 文档创建

✅ **REFACTOR_TODO.md**
- 详细记录待重构任务（P0/P1/P2）
- 列出依赖关系和时间线
- 标注当前不可编译的模块及原因

✅ **重构注释**
- `src/agent/_REFACTOR_NOTE.ts` - 说明 agent/ 目录的重构状态

---

## 当前状态

### ✅ 可编译
- `npm run typecheck` - **通过** ✓
- 所有 TypeScript 类型错误已修复
- 代码库处于"可编译但不可运行"状态

### ⚠️ 不可运行
- `npm start` - 显示友好错误信息："Application is being refactored"
- 原因：核心逻辑依赖的实现（BrowserDriver、新工具集）尚未完成

### 🔧 保留并可工作的模块

以下模块不依赖电商概念，可以独立工作：
- ✅ `src/confirm/` - 人工确认原语
- ✅ `src/llm/` - LLM 客户端
- ✅ `src/cli/` - CLI 交互
- ✅ `src/logging/` - 操作审计
- ✅ `src/session/` - 会话持久化
- ✅ `src/trace/` - 轨迹追踪
- ✅ `src/platform/browser*.ts` - 浏览器执行能力（v0.6.0 已验证）
- 🔧 `src/config/` - 配置系统（需清理电商特定字段，但基础设施可用）

### 🚧 需要重构的模块

以下模块依赖临时存根，需要在 v0.7.0 完全重构：
- 🚧 `src/agent/gate.ts` - 使用 `Product` 临时兼容层，需改为 `PageContext`
- 🚧 `src/agent/rollback.ts` - 使用 `ProductStore` 临时接口，需改为 `BrowserDriver`
- 🚧 `src/agent/loop.ts` - 使用 `StoreBundle` 临时接口，需改为注入 `BrowserDriver`
- 🚧 `src/kernel/kernel.ts` - 装配逻辑需要重构
- 🚧 `src/tools/` - 空注册表，等待新工具实现

---

## 下一步行动（v0.7.0）

### P0：核心重构（恢复可运行状态）

**1. 实现 BrowserDriver 的第一个实现**
- 位置：`src/platform/agentBrowserDriver.ts`
- 基于现有 `browserExec.ts` 封装
- 实现所有 `BrowserDriver` 接口方法

**2. 重构 gate.ts**
- 将风险定级从"电商规则"改为"通用规则"
- 支持从 Skill 定义自定义风险规则

**3. 重构 rollback.ts**
- 从 `ProductStore` 迁移到 `BrowserDriver`
- 重新设计"逆操作"逻辑（基于 Skill 定义）

**4. 重构 loop.ts**
- 从 `StoreBundle` 迁移到注入 `BrowserDriver`
- 更新工具执行逻辑

**5. 实现新工具集**
- `navigate_to.ts` - 导航到指定页面
- `fill_form.ts` - 填写表单
- `click_element.ts` - 点击元素
- `extract_data.ts` - 从页面提取数据
- `wait_for.ts` - 等待条件满足

**6. 重写 src/index.ts**
- 移除 Shopify 特定逻辑
- 注入 `BrowserDriver` 实例
- 更新配置读取逻辑

### P1：Skill 系统基础（v0.7.0 后半）

**7. 设计 Skill 定义格式（YAML）**

**8. 实现 Skill 加载和解析**

**9. 实现动态决策循环**
- 理解当前页面状态
- 根据 Skill 目标决定下一步动作
- 执行并检查目标达成

### P2：清理和验证（v0.7.0 收尾）

**10. 移除所有临时存根**
- 删除 `src/domain/productStore.ts`
- 删除 `src/domain/orderStore.ts`
- 删除 `src/domain/order.ts`
- 删除 `src/platform/writeOutcome.ts`
- 删除 `src/platform/shopify/token.ts`
- 删除 `src/tools/updatePrice.ts`
- 删除 `src/tools/updateStock.ts`
- 删除 `src/domain/pageContext.ts` 中的临时兼容层

**11. 重写测试用例**
- 恢复 `gate.test.ts`（用 PageContext 替代 Product）
- 为新工具编写测试

**12. 更新文档**
- 删除 `REFACTOR_TODO.md`
- 更新 `README.md`（如果存在）

---

## Git 提交建议

建议分两次提交：

### Commit 1: 产品重定位 - 清理旧代码
```
feat: product repositioning - remove e-commerce specific code

BREAKING CHANGE: Product repositioned from "E-commerce Agent" to "Web Operator Agent"

- Remove all e-commerce domain models (ProductStore, OrderStore, Product, Order)
- Remove Shopify platform adapter
- Remove e-commerce tools (createProduct, updatePrice, updateStock, etc.)
- Remove e-commerce workflows
- Archive old version specs to doc/archive/

This is Phase 1 of the refactoring. Application is not runnable yet.
See REFACTOR_TODO.md for next steps.
```

### Commit 2: 产品重定位 - 新架构类型层
```
feat: product repositioning - new architecture type layer

- Create PageContext (replaces Product)
- Create BrowserDriver contract (replaces ProductStore/OrderStore)
- Add temporary stubs for compilation
- Fix all import paths
- Update CLAUDE.md with new product vision

Type checking passes. Application shows friendly error message.
Runnable state will be restored in v0.7.0.

See REFACTOR_TODO.md for implementation roadmap.
```

---

## 总结

**已完成**：
- ✅ 产品定位明确：Web Operator Agent
- ✅ 旧代码清理完成：所有电商特定代码已删除
- ✅ 新架构定义清晰：PageContext + BrowserDriver
- ✅ 代码可编译：类型检查通过
- ✅ 文档完整：CLAUDE.md + REFACTOR_TODO.md

**待完成（v0.7.0）**：
- 🚧 实现 BrowserDriver
- 🚧 重构核心模块（gate/rollback/loop）
- 🚧 实现新工具集
- 🚧 Skill 系统基础

**预计时间**：v0.7.0 约需 2-3 周完成

---

**备注**：
- 所有删除的代码已提交 git，可随时回退
- 临时存根标记了 `@deprecated`，IDE 会提示
- 所有不可用的功能都有清晰的错误信息指向 REFACTOR_TODO.md
