# Extract Skeleton（站点导航骨架提取）

提取网站的导航骨架 — 描述站点组织方式的章节、页面和链接层次结构。
本步骤不读取页面内容，只发现结构。

## Phase 1: Initial fetch

首先判断是否直接跳过 WebFetch：

**直接使用 Playwright（跳过 WebFetch）的条件（满足任一即跳 Phase 3）：**
- URL 包含 hash 路由（`#/`、`#!/`、`/#/`）
- 框架识别表中已知为 SPA 的框架（见下方框架表中标注 `[SPA-only]` 的行）

否则，使用 WebFetch 对用户提供的 URL 执行以下提取 prompt：

```
Extract the navigation structure of this web page. Return ONLY the navigational elements, not the main page content.

Look for these navigation sources in priority order:
1. Sidebar navigation (left or right side menu with links)
2. Top navigation bar / header menu
3. Table of contents (if it links to other pages, not just anchors within this page)
4. Breadcrumb trail
5. Footer navigation with section links
6. Any "sitemap" or "all pages" index

For each navigational link found, return:
- The link text (label)
- The URL (href, full or relative)
- Its nesting level (use indentation for child items)

Also identify:
- The site title or name
- The site framework if recognizable (Docusaurus, GitBook, ReadTheDocs/Sphinx, Swagger UI, Redoc, Slate, MkDocs, Hugo, Jekyll, VitePress, Nextra, Confluence, or "Unknown")
- Whether this is a single-page site (all content on one page with anchor links) or multi-page (links go to separate pages)

Format the result as a nested markdown bullet list grouped by navigation source. If the page appears to be a landing or marketing page with minimal navigation, note that and list whatever links are present — especially any "Documentation", "API Reference", or "Get Started" links.
```

## Phase 2: Assess and deepen

初始抓取后，评估结果：

**SPA 检测**（优先判断，满足任一条件则跳到 Phase 3-SPA 分支）：
- WebFetch 返回内容仅含 "loading..."、"<div id='root'>"、或类似空壳
- 返回实质性文本少于 50 词（不含 HTML 标签、脚本、样式）
- 框架被识别为 Swagger UI、Redoc、Slate、VitePress、VuePress（这些框架的导航由 JS 生成）

**导航丰富**（侧边栏 5+ 链接，层次清晰）→ 进入 Phase 3。

**着陆/营销页面**（导航链接少，主要是推广内容，但有 "Docs" 或 "Documentation" 链接）→ 跟随该链接用相同提取 prompt 进行第二次 WebFetch。用新结果作为主骨架。

**浅层多级导航**（顶级章节可见但子章节折叠或隐藏）→ 抓取最多 2 个代表性子章节页面以发现更深层结构。深化抓取使用以下简短 prompt：

```
Extract the sidebar or navigation menu from this page. Return ONLY the navigation links as a nested markdown bullet list with link text and URLs. Skip the main page content.
```

**稀疏或受损页面（非 SPA）**（链接极少但有真实 HTML 内容）→ 尝试 sitemap 回退：抓取 `{base-domain}/sitemap.xml`，使用以下 prompt：

```
This is a sitemap. Extract all URLs and organize them into a hierarchy based on their URL path structure. Group URLs that share path prefixes. Return as a nested markdown bullet list.
```

WebFetch 调用总数上限为 3 次。如果 3 次抓取后仍不完整，进入 Phase 3。

## Phase 3: Assemble output

### Phase 3-SPA 分支（当检测到 SPA 时）

当站点被识别为 SPA 且 `browser_navigate` / `browser_snapshot` 工具可用时，执行以下工具调用序列：

1. 调用 `browser_navigate`，参数为目标 URL
2. 调用 `browser_wait_for`，等待 3000 毫秒（等待 JS 渲染完成）
3. 调用 `browser_snapshot` 获取渲染后页面的无障碍树
4. 从无障碍树中提取导航元素：
   - 查找 `role=navigation`、`role=menubar`、`role=list` 等包含链接的元素
   - 跳过 `role=banner`、`role=contentinfo` 的元素
   - 收集所有链接（`role=link`）的文本和 href，保持层次结构
5. 组装为与下方标准输出格式一致的骨架，`structure type` 设为 `single-page`（如果所有链接都是锚点 `#xxx`）或 `multi-page`（如果链接指向不同路径）

**如果 `browser_navigate` / `browser_snapshot` 工具不可用**：
- 在骨架的 Metadata 中注明："⚠️ 本站点为 SPA，当前环境未配置 Playwright — 导航结构无法提取。需要配置 `@playwright/mcp` 才能正确读取此站点。"
- 将 `structure type` 设为 `spa-unresolvable`
- 将已知的 base URL 和框架信息填入骨架，Navigation 部分留空

### 标准输出（WebFetch 成功时）

将所有内容组合为以下输出格式。将相对 URL 解析为基于 base URL 的绝对路径。去重在多个导航源中出现的链接。保持层次结构。

```markdown
## Site Skeleton: {site title or domain}

**URL:** {original URL}
**Framework:** {detected framework or "Unknown"}
**Structure type:** {single-page | multi-page | spa-unresolvable}

### Navigation

- Section Name — /path/to/section
  - Sub-section — /path/to/sub-section
  - Another page — /path/to/another
- Another Section — /path/to/other
  - Child page — /path/to/child

### Metadata

- **Base URL:** {base URL}
- **Total links discovered:** {count}
- **Navigation depth:** {N} levels
- **Nav sources:** {where the links came from: sidebar, navbar, breadcrumbs, sitemap, playwright, etc.}
- **SPA:** {yes | no}  ← 填写此字段，供 browse-standard-workflow Step 3 判断
```

共享 base URL 的链接使用相对路径；否则使用完整 URL。保持输出紧凑可扫描。

## 边缘情况

**JS 渲染的 SPA（Playwright 可用）。** 按 Phase 3-SPA 分支处理，使用 `browser_navigate` + `browser_snapshot` 提取无障碍树中的导航。

**JS 渲染的 SPA（Playwright 不可用）。** 在骨架 Metadata 中注明 `spa-unresolvable`，不要试图猜测结构。

**重定向。** 如果 WebFetch 报告重定向到不同主机，在输出中注明重定向并使用最终 URL 作为 base。

**单页站点**（Swagger UI、Slate、Redoc）。导航链接是同一页面内的锚点片段（`#section-name`）。仍然提取为层次结构，但将 `SPA: yes` 和 `structure type: single-page` 填入 Metadata。

**需要认证的站点。** 如果返回内容包含 "sign in"、"log in" 或 "authentication required" 而非真实导航，清晰报告而非返回垃圾骨架，立即告知用户。

**超大导航（100+ 链接）。** 返回所有链接 — 不截断。按层次组织并在 metadata 中注明总数。

## 框架识别提示

遇到不熟悉的站点布局时，参考 `references/site-patterns.md`。

| 框架 | 识别信号 | 导航位置 | SPA |
|------|---------|---------|-----|
| Swagger UI / OpenAPI `[SPA-only]` | URL 含 `/swagger`、`/api-docs`，"Try it out" 按钮 | 单页，侧边栏为标签锚点链接 | yes |
| Redoc `[SPA-only]` | 三栏布局，左侧边栏，URL 可能含 `/redoc` | 单页，左侧锚点链接 | yes |
| Slate / Shins `[SPA-only]` | 三栏布局（导航 \| 内容 \| 代码示例） | 单页，左栏为锚点链接 | yes |
| VitePress / VuePress `[SPA-only]` | Vue SPA 风格，左侧边栏 + 顶部导航 | 多页（hash 路由） | yes |
| Docusaurus | URL 含 `/docs/`，React，顶部导航栏+左侧边栏 | 多页，左侧边栏分类 | no |
| GitBook | `gitbook.io` 或 GitBook 样式，左侧页面树 | 多页，左侧边栏唯一导航 | no |
| ReadTheDocs / Sphinx | `readthedocs.io`、`.rtfd.io`，左侧可展开章节 | 多页，左侧嵌套章节 | no |
| MkDocs / Material | 左侧边栏，可能有 Tab | 多页，左侧边栏 | no |
| Confluence | Atlassian 样式，页面树 | 多页，左侧树；可能需认证 | no |
| 未知框架 | — | 查侧边栏/顶部导航/面包屑；搜索含 `docs`、`api`、`reference` 的链接；尝试 `/sitemap.xml` | ? |
