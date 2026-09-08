---
title: "内容组织与维护"
sidebar_position: 2
sources:
  - AGENTS.md
  - website/sidebars.ts
  - website/scripts/prepare-docs.mjs
---

# 内容组织与维护

文档按读者的问题组织，源码路径作为证据，不直接作为全部导航结构。

| 栏目 | 回答什么 | 不放什么 |
| --- | --- | --- |
| 开始使用 | 如何完成第一个任务？ | 深入实现细节 |
| 使用指南 | 如何配置、授权、恢复？ | 未落地的产品愿景 |
| 架构与组件 | 当前模块如何分工与协作？ | 逐行转述源码 |
| Harness 工程 | 为什么需要这些机制？ | 无证据的通用结论 |
| 扩展指南 | 如何接入现有扩展边界？ | 未验证的复制模板 |
| 设计记录 | 为什么做这个取舍？状态如何？ | 每次修改的规格书 |
| 工程学习记录 | 某个问题如何分析、证据是什么？ | 无来源的学习流水账 |
| 参考资料 | 某个命令或配置具体是什么？ | 长篇原理教程 |

## 从源码生成高质量内容

1. 先确定读者问题和对应代码入口。
2. 沿真实执行链路读取实现及相关样本，区分产品目标和当前行为。
3. 写职责、输入输出、关键分支、失败边界和验证方式。
4. 为事实添加源码来源；示例必须可运行，未运行的片段明确标注。
5. 实际检查页面与命令，提交时说明验证范围。

自动化适合生成配置清单和来源索引，不适合替代架构判断。当前环境变量页来自 `.env.example`，所以只称“示例值”，不自动推断默认值。

## 页面约定

每篇 Markdown 使用以下 front matter：

```yaml
---
title: 页面标题
sidebar_position: 1
sources:
  - src/harness/kernel/loop.ts
---
```

使用文件路径作为稳定路由；暂不使用自定义 `slug` 和 `id`。同栏通过 `sidebar_position` 排序。跨页面使用相对 Markdown 链接，支持构建时断链检查。

`sources` 是仓库相对文件路径，构建时检查存在性并生成带构建 commit 的源码映射。**检查路径存在不等于检查内容正确。** 正文中的 main 分支源码链接便于日常浏览；审阅固定构建时使用源码映射。

## 内容生命周期

源码 PR 影响公开行为时，同步检查相关文档；移除模块时更新来源映射。不要读取或发布 `doc/archive/` 与 `legacy/` 的历史材料作为当前约束。

未来增加语言、版本化或搜索，应先确认维护需求；第一阶段只维护一套中文文档，不制造重复翻译和版本快照。

## 源码入口

- [AGENTS.md](https://github.com/smallcjy/sellgent/blob/main/AGENTS.md)
- [website/sidebars.ts](https://github.com/smallcjy/sellgent/blob/main/website/sidebars.ts)
- [website/scripts/prepare-docs.mjs](https://github.com/smallcjy/sellgent/blob/main/website/scripts/prepare-docs.mjs)
