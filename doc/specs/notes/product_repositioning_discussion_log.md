# 产品重定位讨论记录

**日期**：2025-07-25  
**参与者**：用户 + Claude Opus 4.8
**后续定档**：本记录保留当时的产品重定位与初始路线假设。2026-07-27 已重新定义 Sellgent 的产品价值，并将 v0.9.0 从“领域知识学习”重构为“Task Workspace + 输入协作闭环”；涉及当前产品价值与 v0.9.0 时，以 `product_value_and_v0.9.0_reframing_discussion_log.md` 和活动路线为准。

## 背景

原产品定位为"电商运营 Agent"，但经过深入思考发现这个定位存在问题。

## 关键发现

### 真正要解决的问题

电商运营者在网页上的频繁重复性操作，本质上是：
- **输入**：自然语言描述的目标
- **过程**：理解网页、执行操作、动态适应变化
- **输出**：完成目标，关键点人工确认

这个能力的本质是**通用网页操作能力**，电商只是第一个应用场景。

### 与 RPA/脚本的本质区别

| 维度 | RPA/脚本 | Web Operator Agent |
|---|---|---|
| 输入 | 固定步骤录制 | 自然语言目标描述 |
| 执行 | 按固定序列执行，DOM 变化就失效 | 动态理解页面状态，自主决定步骤 |
| 适应性 | 无法应对分支和意外 | 动态适应页面变化，处理异常 |
| 可复用性 | 一个脚本对应一个固定流程 | 一个 Skill 定义目标，可适应多种页面结构 |

### 与 Claude Code 的类比

- **Claude Code**：与本地文件系统交互
- **Web Operator Agent**：与网页交互

## 产品重定位

### 从

> "电商运营 Agent" —— 需要硬编码大量电商领域知识

### 到

> "Web Operator Agent" —— 能学会任何网页操作流程的 agent

### 核心价值主张

让用户通过自然语言定义目标、由 agent 动态执行网页操作的智能系统。用户不需要写脚本，只需描述"想做什么"和"哪里需要确认"，agent 会：
- 理解当前页面
- 自主决定操作步骤
- 在关键点请求人工审核

## 架构影响

### 护城河重新定位

**护城河不是"懂电商"，而是"带护栏的网页操作代理权"**：

- ✅ **护城河**：管控/问责/可审计链路、特定场景的运营约束、自研契约范式
- ❌ **通货**：领域语义本身（页面元素/表单字段怎么定义）、单点能力（能填表/点按钮）

### 代码库调整

**已删除**（电商特定）：
- `domain/productStore.ts` / `orderStore.ts` / `product.ts` / `order.ts`
- `platform/shopify/` 适配器
- `tools/createProduct.ts` / `updatePrice.ts` / `updateStock.ts` 等电商工具

**保留并演进**（通用能力）：
- `kernel/` —— 内核门面
- `agent/` —— 循环、确认门控、策略、回滚、中断
- `confirm/` —— 人工确认原语
- `llm/` —— LLM 接入
- `platform/browserExec.ts` + `browser.ts` —— 浏览器执行基础能力

**新增方向**（v0.7.0+）：
- `platform/browserDriver.ts` —— 通用网页操作契约（替代 ProductStore/OrderStore）
- `tools/` —— 从电商工具重构为通用网页操作工具（navigate/click/fill/extract/wait）
- `skill/`（待建）—— Skill 定义加载、解析、执行引擎
- `domain/`（待建）—— 页面识别、元素定位策略（**不再是电商领域模型**）

## Skill 系统定位

### Skill 是什么

**Skill = 目标定义 + 约束（确认点/禁止操作）+ 领域知识（页面识别/元素语义）**

### Skill vs 脚本/DSL

Skill **不是** DSL 状态机（预定义步骤序列），而是：
- 目标：要达成什么（如"填写并提交表单"）
- 约束：哪些操作需要确认、哪些操作禁止
- 领域知识：如何识别页面、如何理解元素语义

Agent 根据 Skill 动态编排执行，每轮都调用 LLM 决定下一步。

## 立身判据（原则 6）

Agent 相对脚本的优势只在三个维度成立：
1. **输入多变/非结构化**：LLM 翻译自然语言意图
2. **任务空间开放**：Agent 接管编排决策本身
3. **操作高风险/不可逆**：有可理解语境的确认门

如果某个场景三个维度都不成立，那它就该是脚本，不必套 agent。

## 开发 Skill 审核成果

审查了四个核心开发 skill，移除了所有电商残留要素：

**修正文件**：
- `version-implementation-planner/SKILL.md`
- `version-roadmap-planner/SKILL.md`
- `version-spec-writer/references/first-principles.md`
- `version-spec-writer/references/moat-vs-commodity.md`
- `version-spec-writer/references/model-irreplaceable.md`
- `version-implementation-planner/references/first-principles.md`
- `version-implementation-planner/workflow/03-research.md`
- `version-roadmap-planner/workflow/02-moat-and-script-check.md`

**修正内容**：
- "电商运营 Agent" → "Web Operator Agent"
- variant/SKU/订单 → 页面元素/表单字段
- 改价/查单 → 执行操作/页面状态
- 所有示例从电商特定改为通用网页操作

**原则框架保持不变**：
- 护城河 vs 通货分类
- 模型替不掉的几条约束
- 误操作防护优先
- LLM 做大脑不做手

## 后续演进路线

### v0.7.0：Skill 系统基础架构
- 目标：让 agent 能根据"目标定义"动态执行简单任务
- 核心能力：Skill 定义格式（YAML）、加载解析、基于 Skill 的动态决策循环

### v0.8.0：交互式 Skill 构建器
- 目标：让用户通过对话创建 Skill
- 工作流：描述目标 → agent 提问澄清 → 在实际页面上指定元素 → 生成 Skill 定义

### v0.9.0：领域知识学习
- 目标：agent 在执行过程中学习和积累领域知识
- 能力：记录"有效的操作模式"，下次遇到类似情况参考历史经验

### v1.0.0：生产就绪
- 多用户、权限管理
- Skill 市场
- 性能优化

## 决策理由

### 为什么重定位

1. **可扩展性**：通用能力可应用到任何需要网页操作的场景（HR系统、财务系统、数据采集等）
2. **护城河清晰**：护城河是"带护栏的代理权"，不是"懂某个垂直领域"
3. **架构简洁**：核心不认具体平台，全经 Skill 定义的领域知识理解
4. **避免过度工程**：不需要为每个垂直领域建立完整的领域模型

### 风险与应对

**风险**：失去垂直领域的深度
**应对**：通过 Skill 系统沉淀领域知识，深度按需加载而非预置

**风险**：通用化导致什么都做不好
**应对**：先在一个场景（电商运营）做深，验证通用能力足够后再扩展

## 关键文档更新

- ✅ `CLAUDE.md` 已更新产品定位
- ✅ 四个开发 skill 已移除电商残留
- ⏸ 版本路线图（v0.7.0+）待编写
