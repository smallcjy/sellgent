---
title: "部署与文档 CI/CD"
sidebar_position: 3
sources:
  - website/package.json
  - website/docusaurus.config.ts
  - website/scripts/prepare-docs.mjs
---

# 部署与文档 CI/CD

本站是 Docusaurus 静态站，构建结果在 `website/build/`，不需要运行 Sellgent、模型服务或数据库。现有 `site/` 演示项目保持独立。

## 本地开发与预览

从仓库根目录执行：

```bash
npm --prefix website ci
npm --prefix website start
```

默认开发地址为 `http://localhost:3000/sellgent/`。发布前检查生产构建：

```bash
npm --prefix website run typecheck
npm --prefix website run build
npm --prefix website run serve
```

## GitHub Actions 流程

- Pull Request：安装锁定依赖，检查网站 TypeScript、来源路径和站内链接，构建静态站。
- main 分支 push：运行相同检查，通过后上传 Pages artifact 并部署。
- 手动运行：在 main 分支可触发同样的发布流程。
- 部署权限仅分配给部署 job；构建 PR 不需要发布凭据。

首次上线需要仓库维护者在 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions**，再将本次变更合入 main。

预设公开地址是 [smallcjy.github.io/sellgent](https://smallcjy.github.io/sellgent/)。这是配置目标，不代表此刻已经开通或发布。

## 自定义域名或其他静态托管

`DOCS_URL` 设置站点 origin，`DOCS_BASE_URL` 设置部署路径，必须以 `/` 开头和结尾。例如根域名部署：

```bash
DOCS_URL=https://docs.example.com DOCS_BASE_URL=/ npm --prefix website run build
```

环境变量需要在构建时设置，不能只修改服务器地址。构建器和 LLM 文档索引共用这两个值，避免静态资源、canonical 和导出链接指向不同路径。

修改 Actions 中的同名环境配置，并按托管平台设置自定义域名和 DNS。不要未经验证直接把当前项目子路径改成根路径。

## 回滚与限制

修复或回退有问题的文档提交后重新部署。首次发布前需确认 Pages 功能与权限可用；工作流文件存在不代表发布设置已经完成。

目前 PR 只做构建检查，不生成公开预览链接。暂不接入第三方搜索、多版本文档和自动翻译，减少初期维护面。

## 源码入口

- [website/package.json](https://github.com/smallcjy/sellgent/blob/main/website/package.json)
- [website/docusaurus.config.ts](https://github.com/smallcjy/sellgent/blob/main/website/docusaurus.config.ts)
- [website/scripts/prepare-docs.mjs](https://github.com/smallcjy/sellgent/blob/main/website/scripts/prepare-docs.mjs)
