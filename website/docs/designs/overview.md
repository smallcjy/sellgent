---
title: "设计记录：范围与状态"
sidebar_position: 1
sources:
  - PRODUCT.md
  - doc/decisions/normalized-action-plan.md
  - src/harness/kernel/actionPlan.ts
---

# 设计记录：范围与状态

设计记录用于解释跨组件决策及其取舍，不是给每个改动增加一份规格书。

本栏的初始内容是对现有决策及当前代码的整理，而非新提案。现存决策文件仍在仓库 `doc/decisions/` 中；网站提供阅读入口，不搬动它们。

## 已整理的决策

- [归一化动作计划](normalized-action-plan.md)：区分风险分类与并发调度，在执行副作用前固化动作计划。

## 状态标记

每篇设计正文应明确写出以下状态之一：

| 状态 | 含义 |
| --- | --- |
| 提议 | 尚未批准或落地，不能当成运行时承诺 |
| 已采纳、待实现 | 方向已明确，但行为仍以当前源码为准 |
| 已实现 | 提供当前代码入口与实际验证依据 |
| 已替代 | 解释替代原因，并指向接替的决策 |

“已实现”也需要描述剩余边界；文件存在和类型检查通过，不足以证明外部系统上的正确性。

## 后续组件设计放在哪里

新组件先说明要解决的问题、职责归属、权限与副作用、状态持久化、兼容与回滚方式，以及一个可执行成功检查。只在确有跨模块决策时增加设计记录，不为尚未出现的组件创建空页面。

涉及 Gate、审批、审计或原子性时，必须按仓库 guard-change 流程处理。文档网站的目录不会替代开发流程，也不重新引入已废止的逐版本规格书。

## 源码入口

- [PRODUCT.md](https://github.com/smallcjy/sellgent/blob/main/PRODUCT.md)
- [doc/decisions/normalized-action-plan.md](https://github.com/smallcjy/sellgent/blob/main/doc/decisions/normalized-action-plan.md)
- [src/harness/kernel/actionPlan.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/kernel/actionPlan.ts)
