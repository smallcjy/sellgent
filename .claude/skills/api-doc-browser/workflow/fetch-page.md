# Fetch Page（页面内容抓取）

读取单个网页，返回剥离导航元素后的干净 Markdown 正文内容。
不发现站点结构、不跟随链接 — 一次只读一个页面。

## 工具选择（执行前先判断）

在开始抓取之前，根据以下条件决定使用哪个工具：

| 条件 | 使用 |
|------|------|
| URL 包含 hash 路由（`#/`、`#!/`、`/#/`） | 直接跳 Phase 2（Playwright） |
| extract-skeleton 骨架的 `SPA: yes` | 直接跳 Phase 2（Playwright） |
| extract-skeleton 骨架的 `structure type: spa-unresolvable` | 直接跳 Phase 2（Playwright），若不可用则报告无法读取 |
| 其他情况 | Phase 1（WebFetch），失败后 Phase 2 |

## Phase 1: Fetch the page（WebFetch）

使用 WebFetch 抓取目标 URL，使用以下提取 prompt：

```
Extract the main body content of this web page. IGNORE all navigation elements: sidebars, navbars, header menus, footer links, breadcrumbs, table of contents, ads, cookie banners, and any other non-content chrome.

Return ONLY the substantive page content, formatted as clean Markdown:
- Preserve heading hierarchy (h1, h2, h3, etc.)
- Preserve code blocks with language tags when available
- Preserve tables in Markdown table format
- Preserve ordered and unordered lists
- Preserve inline code, bold, italic formatting
- Preserve image alt text as ![alt](url) if images are meaningful to the content
- For API documentation: preserve method, path, parameters, request/response examples exactly

Do not add any wrapper, metadata, or commentary. Start directly with the page content.
```

**SPA 检测** — 满足以下任一条件即判断为 SPA 失败，进入 Phase 2：
- 返回内容仅含 "loading..."、空 `<div>`、或空壳 HTML
- 返回实质性文本少于 50 词（不含 HTML 标签和脚本）
- 内容完全是 JavaScript 错误或空白

如果 WebFetch 返回丰富的文本内容，直接进入"输出格式"步骤。

## Phase 2: Playwright fallback（SPA 页面或 WebFetch 失败）

**仅在 `browser_navigate`、`browser_wait_for`、`browser_snapshot` 工具可用时执行此 Phase。**

按以下顺序依次调用工具（每一步依赖上一步的结果，不可跳过或并行）：

**步骤 1：** 调用 `browser_navigate`
- 参数：目标 URL（完整 URL，不截断）

**步骤 2：** 调用 `browser_wait_for`
- 参数：`time: 3000`（等待 3000 毫秒让 JS 完成渲染）
- 如果页面有已知的内容选择器（如 `.content`、`main`、`[role=main]`），可改用元素等待以更快完成

**步骤 3：** 调用 `browser_snapshot`
- 无需额外参数，获取当前渲染状态的完整无障碍树

**步骤 4：从无障碍树提取正文内容**

从 `browser_snapshot` 返回的无障碍树中：
- **跳过**这些 role 的元素（它们是导航/布局）：
  - `banner`、`navigation`、`menubar`、`menu`、`contentinfo`
  - 仅包含链接列表的 `list` 元素（没有描述性文本）
- **保留**这些 role 的元素（它们是正文）：
  - `main`、`article`、`region`（命名的区域）
  - `heading`（标题）
  - `paragraph`、`text`（文本段落）
  - `table`、`row`、`gridcell`（表格）
  - `code`（代码块）
  - `list`、`listitem`（含描述性文本的列表）
- 按 DOM 顺序遍历保留的元素，还原层次结构

**步骤 5：格式化为 Markdown**

将提取内容按以下规则转换：
- `heading` 级别 → `#`/`##`/`###` 等
- `code` 元素 → 代码围栏块（` ``` ` 或行内反引号）
- `table` → Markdown 表格
- `list` / `listitem` → `- ` 或 `1. `

**如果 Phase 2 也失败**（browser_snapshot 返回空树、工具报错、或提取后内容仍少于 30 词）：
- 报告："无法读取此页面内容。WebFetch 返回空壳（SPA），Playwright 快照无法提取有效内容。"
- 不要重试相同 URL，不要猜测内容。

**如果 Playwright 工具不可用**：
- 报告："此页面为 JS 渲染的 SPA，当前环境未配置 `browser_navigate` / `browser_snapshot` 工具，无法读取内容。请在 Claude Code 配置中添加 `@playwright/mcp`。"

## 输出格式

返回无包装的干净 Markdown。输出应读起来像是有人将页面内容复制粘贴到 Markdown 文件中：

```markdown
# Page Title

Introduction paragraph here.

## Section heading

Content of the section...

### Sub-section

More content, including:

- List items
- With details

| Column A | Column B |
|----------|----------|
| data     | data     |
```

不要加元数据头、"Source URL:" 前缀、或 "---" 分隔符包裹内容。只要内容本身。

## 边缘情况

**需要认证的页面。** 如果返回的内容是登录表单或 "please sign in" 消息，清晰报告："This page requires authentication. The content cannot be read without signing in."

**超长页面。** 某些文档页面极长（如单页完整 API 参考）。返回完整内容 — 让后续步骤或用户决定关注什么。如果页面长到可能超出上下文限制，对与当前任务不太相关的部分进行摘要。

**分页内容。** 如果页面有 "Next page" 或分页控件，只读取当前页。在末尾注明："This page has additional pages/sections" 以便后续步骤知道可以请求更多。

**空页面或错误页面。** 如果页面返回 404、500 或确实为空，清晰报告状态而非返回空内容。
