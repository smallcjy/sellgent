---
title: "Agent Harness 工程地图"
sidebar_position: 1
sources:
  - src/harness/kernel/loop.ts
  - src/harness/session/contextPacking.ts
  - src/harness/durable/run.ts
  - src/harness/memory/retrieval/controller.ts
---

# Agent Harness 工程地图

这里的 Harness 指包围模型、让任务能够执行和被验证的工程层。模型提出候选动作；Harness 管理可见信息、工具协议、执行权限、状态与证据。

本栏目先解释可迁移的工程问题，再链接 Sellgent 的实现，不把目录组织成源码文件清单。

| 工程问题 | 阅读入口 | Sellgent 对应模块 |
| --- | --- | --- |
| 如何把模型输出变成可执行动作？ | [工具协议与调度](tool-protocol.md) | Kernel、ActionPlan |
| 上下文不够时保留什么？ | [上下文工程](context-engineering.md) | Session、ObservationLifecycle |
| 谁允许写入，写后如何证明？ | [授权与副作用](approval-and-effects.md) | Gate、Channel |
| 进程退出后，什么能重试？ | [持久执行与恢复](durability-and-recovery.md) | Run、Action、CompletionGate |
| 记忆应该何时进入上下文？ | [记忆与证据](memory-and-evidence.md) | Memory、RetrievalController |
| 怎样验证 Agent 真正变好了？ | [验证与评估](evaluation.md) | 实际任务、样本与审计 |

## 建议学习顺序

先读一次回合的工具协议，然后看上下文投影，再看写入授权。最后理解恢复：只有先清楚副作用和证据，才能判断一个中断动作是否可以再次执行。

“增加重试”“增加记忆”“扩大上下文”都不是通用解法。分别问：失败是否可重试？记忆能否追溯来源？旧观察是否仍能定位当前页面？

## 内容边界

- **架构与组件**说明 Sellgent 现在怎么工作。
- **Harness 工程**解释这类系统为什么需要某种机制，以及它有什么代价。
- **设计记录**记具体决策及其实现状态。
- **工程学习记录**记有证据的案例与尚未验证的问题，不把单次观察包装为通用结论。

## 源码入口

- [src/harness/kernel/loop.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/kernel/loop.ts)
- [src/harness/session/contextPacking.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/session/contextPacking.ts)
- [src/harness/durable/run.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/durable/run.ts)
- [src/harness/memory/retrieval/controller.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/memory/retrieval/controller.ts)
