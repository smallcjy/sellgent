# Sellgent 文档站

独立的 Docusaurus 3 项目，不修改根项目运行时或现有 `site/` 演示项目。

从仓库根目录执行：

```bash
npm --prefix website ci
npm --prefix website start
npm --prefix website run typecheck
npm --prefix website run build
npm --prefix website run serve
```

预览路径为 `http://localhost:3000/sellgent/`。

- 内容：`docs/`，分类由 `sidebars.ts` 维护。
- 每页声明 `title` 与 `sources`，构建检查来源文件存在性。
- 自动生成：环境变量参考、LLM 文档索引/全文与源码映射；不提交生成结果。
- 只从公共文档和 `.env.example` 生成内容，不读取真实凭据或运行数据。
- PR 构建；main 构建后部署 GitHub Pages。维护者需先将 Pages Source 设为 GitHub Actions。
- 默认地址配置为 `https://smallcjy.github.io/sellgent/`；是否上线取决于仓库发布设置与部署结果。
- 自定义托管在构建时设置 `DOCS_URL` 与 `DOCS_BASE_URL`。

内容维护与发布的完整说明见 `docs/developer-guide/`。新建 Markdown 仍遵守仓库 `AGENTS.md` 的授权要求。
