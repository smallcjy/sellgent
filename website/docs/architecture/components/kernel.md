---
title: "Kernel：回合与工具调度"
sidebar_position: 4
sources:
  - src/harness/kernel/loop.ts
  - src/harness/kernel/tools.ts
  - src/harness/kernel/actionPlan.ts
  - src/harness/kernel/toolDispatch.ts
  - src/harness/durable/completionGate.ts
---

# Kernel：回合与工具调度

**职责：**把用户目标、模型回合、工具动作和任务终态连接起来。

## 一轮不是一句模型回答

Kernel 构造模型可见上下文，取得模型响应，归一化动作计划，然后调度工具。响应与计划需要进入持久执行状态，以支持中断后的判断。

当前工具面包括浏览器 argv 工具 `browser`、语义能力工具 `browser_capability`、人工输入、检索证据、按需知识，以及 `complete_task` 和 `report_blocked` 等任务协议工具。准确 schema 以 `tools.ts` 为准。

## 风险和并发分开

动作的风险分类决定是否经过 Gate；并发属性决定是否可以并行执行。只读不必然并行安全，例如共享页面上的导航和读取仍可能互相影响。

归一化计划还利用资源读写关系组织执行波次。包含写入的轮次不能混入其他工具调用；不合法的批次应在产生副作用前被拒绝。

## 完成请求不是完成事实

模型的 `complete_task` 是候选终结请求。最终需要共享 CompletionGate 检查持久证据与当前事实，不能仅凭自然语言“已完成”进入成功终态。

`report_blocked` 用于表达无法继续的情况，不应成为规避未决副作用或验证缺口的方法。

## 源码入口

- [src/harness/kernel/loop.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/kernel/loop.ts)
- [src/harness/kernel/tools.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/kernel/tools.ts)
- [src/harness/kernel/actionPlan.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/kernel/actionPlan.ts)
- [src/harness/kernel/toolDispatch.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/kernel/toolDispatch.ts)
- [src/harness/durable/completionGate.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/durable/completionGate.ts)
