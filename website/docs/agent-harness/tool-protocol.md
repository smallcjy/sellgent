---
title: "工具协议与动作调度"
sidebar_position: 2
sources:
  - src/harness/kernel/tools.ts
  - src/harness/kernel/actionPlan.ts
  - src/harness/durable/actionPlan.ts
  - src/harness/kernel/toolDispatch.ts
---

# 工具协议与动作调度

模型的工具调用仍是候选输入，需要 schema 校验、风险分类、资源约束与持久化，才能成为可执行计划。

## 分开回答两个问题

| 维度 | 问题 | 例子 |
| --- | --- | --- |
| 风险 | 是否需要审批，或应当拒绝？ | 写入经过 Gate；未知命令拒绝 |
| 并发 | 两个动作能否一起执行？ | 两个共享页面操作可能必须串行 |

“只读”并不推出“并行安全”；“可以重试”也不推出“没有副作用”。导航虽然不是业务字段写入，却会改变随后读取的页面。

## 当前执行契约

Sellgent 将工具批次归一化为动作计划，绑定本轮能力信息并检查风险与资源关系。在产生副作用前拒绝不合法批次。写操作所在批次必须满足单工具调用约束。

归一化响应与计划一起持久化；恢复使用已经记录的计划，避免进程重启后按新版启发式重新解释旧响应。

## 为什么不能只让模型保证顺序

prompt 可以解释“先观察再写入”，但不能证明输出一定遵守。关键顺序和权限应由代码检查，而不是依赖模型自觉。

相应代价是协议维护：工具 schema、归一化规则、恢复读取与文档需要一起更新。参见[归一化动作计划决策](../designs/normalized-action-plan.md)。

## 源码入口

- [src/harness/kernel/tools.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/kernel/tools.ts)
- [src/harness/kernel/actionPlan.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/kernel/actionPlan.ts)
- [src/harness/durable/actionPlan.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/durable/actionPlan.ts)
- [src/harness/kernel/toolDispatch.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/kernel/toolDispatch.ts)
