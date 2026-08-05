---
name: api-doc-browser
description: >
  Browse and understand API documentation websites in real-time to complete user tasks.
  Use this skill when the user provides an API documentation URL along with a task
  (e.g., "read this API doc and tell me how to authenticate", "look at this API and
  help me call the search endpoint", "browse this doc and summarize the available endpoints").
  Triggers on: API doc URLs + task descriptions, requests to understand/explore/browse
  online API references, questions about how to use a specific API given its doc link.
  Do NOT use for: local file reading, OpenAPI/Swagger JSON file parsing, or general web search.
---

# API Doc Browser

浏览 API 文档网站以完成用户任务。不在本地持久化任何内容 — 一切保留在工作上下文中。

本 skill 是自包含的编排器，站点骨架提取和页面内容读取均由内部 workflow 完成。

**不要预加载任何 references 文件**。按需读取 workflow 文件，每次读取前在对话中输出 `[workflow-load] <文件>` 日志。

## References 索引

| 文件 | 加载位置 | 条件 |
|------|---------|------|
| `references/L3-workflows/browse-standard-workflow.md` | Step 2 | 始终 |
| `references/site-patterns.md` | Step 2（内部）或按需 | 遇到不熟悉的站点框架时 |

## 标准执行流程

### Step 1: 输入校验

- 确认用户提供了有效的 API 文档 URL
- 确认用户的任务描述（要查什么、要做什么）

### Step 2: 工作

- **⇨ 读取** `references/L3-workflows/browse-standard-workflow.md`
- 按其 Step 1（发现结构）→ Step 2（规划阅读）→ Step 3（读取页面）→ Step 4（回应任务）执行

  - Step 1 内部：**⇨ 读取** `workflow/extract-skeleton.md`，按其 Phase 1 → Phase 2 → Phase 3 完成骨架提取
  - Step 3 内部：**⇨ 读取** `workflow/fetch-page.md`，按其 Phase 1（→ Phase 2 如需）完成页面内容抓取

### Step 3: 自检

无 — 本技能产出为即时信息综合，不适用自检循环。

### Step 4: 自进化信息收集

无

## 功能大分类 Index

无 L2 层 — 单一用途 skill，直接路由到 L3：

| L3 工作流程 | 说明 |
|------------|------|
| `references/L3-workflows/browse-standard-workflow.md` | API 文档浏览标准流程（编排 workflow/ 内部步骤） |

## 内部 Workflow 索引

| Workflow 文件 | 用途 | 调用方 |
|--------------|------|-------|
| `workflow/extract-skeleton.md` | 提取站点导航骨架（Phase 1-3） | browse-standard-workflow Step 1 |
| `workflow/fetch-page.md` | 读取单页内容并返回干净 Markdown（Phase 1-2） | browse-standard-workflow Step 3 |
