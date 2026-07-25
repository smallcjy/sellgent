# 重构任务清单

本文件记录产品重定位后需要重构但暂未完成的代码模块。

## 背景

产品从"电商运营 Agent"重定位为"网页操作 Agent"，核心架构从"电商领域适配"转向"通用网页操作"。

已删除：
- `src/domain/` —— 电商领域模型（ProductStore、OrderStore、Product、Order）
- `src/platform/shopify/` —— Shopify 特定适配器
- `src/tools/` 中的所有电商工具（createProduct、updatePrice、updateStock 等）
- `src/workflow/` —— 电商工作流
- `src/platform/writeOutcome.ts` —— 电商写操作结果处理

保留但需要重构：
- `src/agent/gate.ts` —— 管控门控，当前依赖 `Product` 类型
- `src/agent/loop.ts` —— 核心循环，当前依赖 `ProductStore`/`OrderStore`
- `src/agent/rollback.ts` —— 回滚服务，当前依赖 `Product`/`ProductStore`/`OrderStore`
- `src/agent/gate.test.ts` —— gate 单元测试，依赖电商概念
- `src/tools/registry.ts` 和 `src/tools/index.ts` —— 工具注册表，需要重新定义工具集
- `src/kernel/kernel.ts` —— 内核装配工厂，依赖 stores 注入
- `src/index.ts` —— 入口，当前只支持 Shopify

---

## 重构任务（按优先级）

### P0：定义新的核心抽象（v0.7.0 前置）

**目标**：替换电商特定类型为通用网页操作类型

#### 任务 1：定义 `PageContext` 类型（替代 `Product`）

位置：`src/domain/pageContext.ts`（新建）

```typescript
/**
 * 当前页面上下文 —— 替代原来的 Product。
 * 
 * 用于 gate.ts 的风险定级和 rollback.ts 的状态快照。
 * 不再是电商领域模型，而是通用的"当前操作目标的状态快照"。
 */
export interface PageContext {
  /** 操作目标的唯一标识（如商品ID、订单ID、用户ID，取决于 Skill） */
  targetId: string;
  
  /** 操作目标的可读标题 */
  title?: string;
  
  /** 当前页面 URL */
  url: string;
  
  /** 状态快照（键值对，由 Skill 定义哪些字段需要追踪） */
  state: Record<string, any>;
  
  /** 页面类型（由 Skill 的 domain_knowledge 识别） */
  pageType?: string;
}
```

#### 任务 2：定义 `BrowserDriver` 契约（替代 `ProductStore`/`OrderStore`）

位置：`src/platform/browserDriver.ts`（新建）

```typescript
/**
 * 浏览器操作契约 —— 替代原来的 ProductStore/OrderStore。
 * 
 * 这是通用的网页操作抽象，不包含任何电商特定概念。
 */
export interface BrowserDriver {
  /** 导航到指定 URL */
  navigate(url: string): Promise<void>;
  
  /** 获取当前页面快照（accessibility tree） */
  snapshot(): Promise<PageSnapshot>;
  
  /** 查找元素（通过语义描述，如"价格输入框"） */
  find(description: string): Promise<ElementRef | null>;
  
  /** 点击元素 */
  click(target: ElementRef): Promise<void>;
  
  /** 填写表单字段 */
  fill(target: ElementRef, value: string): Promise<void>;
  
  /** 执行 JavaScript（用于复杂逻辑） */
  eval(code: string): Promise<any>;
  
  /** 提取数据（从当前页面） */
  extract(schema: ExtractionSchema): Promise<Record<string, any>>;
  
  /** 关闭浏览器会话 */
  close(): Promise<void>;
}

/** 页面快照（来自 agent-browser snapshot） */
export interface PageSnapshot {
  url: string;
  title: string;
  refs: Record<string, SnapshotNode>;
}

/** 元素引用（用于后续操作） */
export interface ElementRef {
  ref: string;  // agent-browser 返回的 ref
  role: string;
  name?: string;
}

/** 数据提取 schema */
export interface ExtractionSchema {
  fields: Array<{
    name: string;
    selector: string;
    type: 'text' | 'number' | 'boolean';
  }>;
}
```

#### 任务 3：重构 `gate.ts`

**改动点**：
1. 将 `import type { Product }` 改为 `import type { PageContext }`
2. 风险定级逻辑从"电商规则"（价格跌幅、库存归零）改为"通用规则"（状态变化幅度、危险操作标记）
3. `classifyRisk` 函数签名：`(tool, args, current: Product | undefined, th)` → `(tool, args, context: PageContext | undefined, th)`

**兼容性策略**：
- 初期可以保留原来的电商规则作为"默认规则"
- 未来通过 Skill 定义自定义风险规则

#### 任务 4：重构 `rollback.ts`

**改动点**：
1. `RollbackDeps.store: ProductStore` → `driver: BrowserDriver`
2. 删除 `orderStore` 依赖（订单特定逻辑）
3. `buildInversePlan` 函数：从"price/stock 字段回滚"改为"通用状态字段回滚"

**难点**：
- 回滚的可逆性判定：原来是"是否可以再调一次 setPrice/setStock"，现在要改为"是否可以再执行一次相反的浏览器操作"
- 可能需要 Skill 定义每个操作的"逆操作"

#### 任务 5：重构 `loop.ts`

**改动点**：
1. `KernelState.stores: { product: ProductStore, order: OrderStore }` → `driver: BrowserDriver`
2. 工具执行时传递 `driver` 而非 `store`

#### 任务 6：重构工具层 `src/tools/`

**目标**：从"电商工具"改为"网页操作工具"

新的工具集：
- `navigate_to.ts` —— 导航到指定页面
- `fill_form.ts` —— 填写表单
- `click_element.ts` —— 点击元素
- `extract_data.ts` —— 从页面提取数据
- `wait_for.ts` —— 等待条件满足

工具 schema 示例：
```typescript
{
  name: 'fill_form',
  description: 'Fill a form field on the current page',
  schema: {
    element_description: 'string',  // 语义描述，如 "price input"
    value: 'string'
  },
  kind: 'write',
  baseRisk: 'medium'
}
```

---

### P1：实现新的执行层（v0.7.0）

#### 任务 7：实现 `BrowserDriver` 的第一个实现

位置：`src/platform/agentBrowserDriver.ts`（新建）

基于现有的 `browserExec.ts` 封装，实现 `BrowserDriver` 接口。

#### 任务 8：重写 `src/index.ts` 入口

**改动点**：
1. 删除 Shopify 特定逻辑
2. 改为注入 `BrowserDriver` 实例
3. 配置改为通用的浏览器配置（不再是平台特定）

---

### P2：清理测试用例（v0.7.0）

#### 任务 9：删除或重写依赖电商概念的测试

需要处理的测试文件：
- `src/agent/gate.test.ts` —— 重写测试用例，用 PageContext 替代 Product
- 所有 `*.contract.test.ts` —— 删除（电商契约测试）

---

## 临时状态

**当前状态**：代码库处于"不可编译"状态
- 原因：核心模块依赖已删除的 `domain/` 类型
- 解决：完成上述 P0 任务后恢复编译

**可独立工作的模块**（不依赖电商类型）：
- `src/confirm/` —— 人工确认原语 ✅
- `src/llm/` —— LLM 客户端 ✅
- `src/cli/` —— CLI 交互 ✅
- `src/logging/` —— 操作审计 ✅
- `src/session/` —— 会话持久化 ✅
- `src/trace/` —— 轨迹追踪 ✅
- `src/config/` —— 配置系统（需要清理电商特定字段）
- `src/platform/browser*.ts` —— 浏览器执行能力 ✅

---

## 下一步行动

1. **立即**：创建 `PageContext` 和 `BrowserDriver` 类型定义（任务 1-2）
2. **v0.7.0 前**：重构 gate/rollback/loop（任务 3-5）
3. **v0.7.0 中**：实现新工具集 + BrowserDriver（任务 6-7）
4. **v0.7.0 后**：清理测试用例（任务 9）
