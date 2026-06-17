# API Doc Browser — 标准工作流程

浏览 API 文档网站以完成用户任务。不在本地持久化任何内容 — 一切保留在工作上下文中。

## Step 1: 发现站点结构

读取 `workflow/extract-skeleton.md`，按其 Phase 1 → Phase 2 → Phase 3 执行导航骨架提取。

返回内容包括：
- 站点框架（Swagger、Docusaurus、自定义等）
- 结构类型（single-page 或 multi-page）
- 所有可导航章节及其 URL 的层次结构
- 元数据（总链接数、导航深度）

从骨架中构建 API 文档的心智地图：认证文档在哪里、端点参考在哪里、指南在哪里、错误码在哪里？

如果骨架报告站点需要认证或完全为空，立即告知用户而非盲目继续。

## Step 2: 规划阅读策略

基于用户任务和骨架，决定读取哪些页面。要有策略 — 不要全部读取：

| 任务类型 | 读取内容 |
|---------|---------|
| 特定端点 | 在骨架中找到该端点的页面，读取它 |
| 认证 | 找到 auth/security 章节，读取它 |
| 完整 API 概览 | 读取概览页 + 认证 + 2-3 个代表性端点组 |
| 特定功能（限流、分页、错误） | 在骨架中找到该章节，读取它 |
| "总结这个 API" | 读取概览、认证，从骨架扫描端点组名称 |

对于 **单页站点**（structure type "single-page"），一次 fetch-page 调用即可获取全部内容 — 无需规划多次读取。

对于 **多页站点**，优先读取最相关的 2-5 个页面。如果第一批不够回答问题，可以继续读取更多。

## Step 3: 读取页面

读取 `workflow/fetch-page.md`，按其"工具选择"表和 Phase 1/Phase 2 执行页面内容抓取。

对 Step 2 中确定的每个页面逐一执行。`fetch-page.md` 返回剥离导航元素后的干净 Markdown 内容。

**传递骨架上下文：** 在执行 fetch-page 之前，检查 Step 1 骨架的 Metadata：
- 如果 `SPA: yes` → 告知 fetch-page 直接使用 Playwright（跳过 WebFetch）
- 如果 `structure type: spa-unresolvable` → 告知 fetch-page Playwright 未配置，按其降级流程报告
- 如果 `SPA: no` 或字段缺失 → fetch-page 按默认流程从 WebFetch 开始

这是你需要主动判断并传递的信号，不会自动发生。

逐页读取，每次读取后评估：
- 是否有足够信息完成任务？→ 进入 Step 4
- 是否需要更多细节？→ 读取下一个最相关的页面
- 页面是否引用了需要的其他章节？→ 加入阅读列表

## Step 4: 回应用户任务

获得足够上下文后，直接完成任务。不要倾倒原始内容 — 综合并回答。

**端点说明**使用以下格式：
```
### endpoint_name

**Method:** GET/POST
**Path:** /api/v1/resource
**Description:** What this endpoint does

**Parameters:**
| Name | Type | Required | Description |
|------|------|----------|-------------|
| param | string | yes | what it does |

**Response:**
| Field | Type | Description |
|-------|------|-------------|
| field | string | what it contains |

**Example request:**
(code block)

**Example response:**
(code block)
```

**API 摘要**涵盖：base URL、认证方式、主要资源组、关键端点、限流（如有）。

**集成帮助**提供从文档示例改编的可运行代码片段。

**对比**以表格展示差异。

如果找不到用户需要的信息，说明你查看了什么以及在哪里卡住了，以便用户引导你到正确的页面。

## 浏览原则

**懒而聪明。** 骨架通常能告诉你足够多的信息来跳过大部分页面。侧边栏有 50 个端点组不意味着你要全部读取 — 只读与任务相关的 2-3 个。

**跟随引用。** 如果页面说 "see Authentication for details"，且认证与任务相关，接下来读取该页面。

**尊重上下文限制。** 边读边总结，而非保留每个细节。聚焦于与任务相关的内容。

**识别死胡同。** 如果页面主要是样板内容或没有你需要的信息，继续前进。不要重复读取同一页面。
