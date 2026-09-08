---
title: "归一化动作计划"
sidebar_position: 2
sources:
  - doc/decisions/normalized-action-plan.md
  - src/harness/kernel/actionPlan.ts
  - src/harness/durable/actionPlan.ts
  - src/harness/kernel/tools.ts
---

# 归一化动作计划

**状态：已实现的机制导读。** 本页以当前类型和调度代码说明决策，不新增运行时约束；外部行为仍需真实任务验证。

## 问题

直接按模型返回顺序执行工具，容易把风险判断、并发安排与恢复重放混在一起。一旦规则变更，旧响应还可能在恢复时被解释成另一份执行序列。

## 决策

在分发前形成归一化动作计划。风险使用 `pass_through`、`gated_write`、`deny` 分类；并发安全另行判断。资源读写声明决定执行波次，写入不能与其他工具调用混在同一批次。

模型响应和归一化计划共同提交。恢复消费已保存的计划，而不是重新运行最新启发式。

## 取舍

提前归一化增加了协议和持久结构，但换来可检查的副作用边界和一致的恢复语义。代价是工具 schema、能力绑定、调度和兼容读取需要协同维护。

## 当前术语差异

原决策记录中的旧终结工具称呼不能直接用作今天的接口说明。当前任务终结协议使用 `complete_task` 与 `report_blocked`；以 `tools.ts` 为准。

这个案例说明为什么网站不能只把旧决策文件原样发布：应保留历史理由，同时明确今天的实现差异。

## 源码入口

- [doc/decisions/normalized-action-plan.md](https://github.com/smallcjy/sellgent/blob/main/doc/decisions/normalized-action-plan.md)
- [src/harness/kernel/actionPlan.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/kernel/actionPlan.ts)
- [src/harness/durable/actionPlan.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/durable/actionPlan.ts)
- [src/harness/kernel/tools.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/kernel/tools.ts)
