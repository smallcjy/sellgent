---
title: "参与贡献"
sidebar_position: 1
sources:
  - AGENTS.md
  - PRODUCT.md
  - package.json
---

# 参与贡献

先阅读仓库 `PRODUCT.md` 与 `AGENTS.md`。网站帮助理解实现，不覆盖仓库的产品约束与开发流程。

## 修改运行时

在改代码前，用一句可执行的话说明成功检查。顺序是：运行当前行为 → 修改 → 再运行同一检查 → 比较。

- 普通开发走 dev-loop；审批、审计和 Gate 边界走 guard-change；纯配置和移动走 Mechanical。
- 使用 `npm run typecheck` 与相关样本，并运行受影响的真实任务。
- 当前 trace replay 和 task-set runner 尚未建成，不能把它们写进已完成的检查列表。
- 旧 `npm test` 不是当前发布门禁。
- 每个可验证改动独立提交，保留他人的工作区修改。

## 修改网站

```bash
npm --prefix website ci
npm --prefix website start
npm --prefix website run typecheck
npm --prefix website run build
```

文档通常是 `website/docs/` 下的 Markdown。新增页面需遵守仓库关于新 Markdown 文件的审批要求；本次建站是经用户批准的范围，不代表后续可以自动批量扩写。

构建会生成环境变量参考、`llms.txt`、全文导出和源码映射，检查文档来源路径与站内链接。生成文件不提交；修改它们的输入或生成器。

内容怎么写见[内容维护规范](content-maintenance.md)；部署见[发布文档站](publishing.md)。

## 提交前保护隐私

不要提交实际 `.env`、浏览器 profile、Cookie、运行日志、会话和记忆库。Issue 中只放必要且经人工检查的脱敏片段；不要假设日志自动完成了全面脱敏。

## 源码入口

- [AGENTS.md](https://github.com/smallcjy/sellgent/blob/main/AGENTS.md)
- [PRODUCT.md](https://github.com/smallcjy/sellgent/blob/main/PRODUCT.md)
- [package.json](https://github.com/smallcjy/sellgent/blob/main/package.json)
