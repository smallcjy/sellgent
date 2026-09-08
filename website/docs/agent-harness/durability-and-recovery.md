---
title: "持久执行与恢复"
sidebar_position: 5
sources:
  - src/harness/durable/run.ts
  - src/harness/durable/actionRecovery.ts
  - src/harness/kernel/browserEffectReconciler.ts
  - src/harness/durable/completionGate.ts
---

# 持久执行与恢复

持久化的意义不是让所有任务永远自动继续，而是让系统在中断后知道哪些事情已经确定、哪些仍然不确定。

## 三个关键窗口

| 中断位置 | 已知信息 | 恢复时要避免 |
| --- | --- | --- |
| 模型响应尚未形成可执行计划 | 可能没有工具副作用 | 把半个响应当成有效调用 |
| 动作已发出、结果尚未提交 | 外部效果可能已经发生 | 重复发送写操作 |
| 结果已记录、终态尚未授权 | 有局部事实，未必满足目标 | 将工具成功直接升级为任务成功 |

Run 的执行阶段和 Action 记录用于区分这些情况。恢复逻辑还要检查当时绑定的 Capability 内容，防止同名新版实现改变旧动作的语义。

## 哪些东西不是恢复凭证

旧 DOM ref、旧模型解释、旧的进程内批准凭据，都不能单独作为继续写入的依据。

恢复需要重新取得必要的页面事实，复核副作用和审批状态。证据不足时明确停止或等待，比推测一个成功状态更可靠。

## 完成是一道独立门

`complete_task` 提出完成候选；CompletionGate 根据持久证据和必要的重新验证决定是否允许成功终态。这把“模型相信成功”和“系统有完成依据”分开。

## 源码入口

- [src/harness/durable/run.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/durable/run.ts)
- [src/harness/durable/actionRecovery.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/durable/actionRecovery.ts)
- [src/harness/kernel/browserEffectReconciler.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/kernel/browserEffectReconciler.ts)
- [src/harness/durable/completionGate.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/durable/completionGate.ts)
