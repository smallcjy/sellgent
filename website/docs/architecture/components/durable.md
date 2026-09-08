---
title: "Durable：可恢复的执行状态"
sidebar_position: 6
sources:
  - src/harness/durable/run.ts
  - src/harness/durable/sqliteRunStore.ts
  - src/harness/durable/actionRecovery.ts
  - src/harness/durable/completionGate.ts
  - src/harness/kernel/browserEffectReconciler.ts
---

# Durable：可恢复的执行状态

**职责：**保存一个任务运行到哪里、哪些动作已经发出、审批与证据处于什么状态，以及能否进入终态。

## 不只是存聊天记录

Run 区分生命周期、执行阶段和 resolution。模型响应、归一化计划、工具结果提交情况和 Capability 绑定都属于恢复需要的数据。

SQLite Run Store 与 JSONL 会话记录承担不同职责：前者保存执行事实，后者保存对话历史。不能仅凭最后一条聊天消息推断动作有没有执行。

## 恢复边界

动作已经发送但结果未提交，是最危险的窗口之一。此时重新发出写入可能重复产生业务效果，需要先检查实际页面或其他可获得的外部事实。

浏览器效果协调模块参与判断，而不是统一“重试最近一步”。没有足够证据时，保持未决或明确阻塞，比制造确定的成功更正确。

## 完成检查

CompletionGate 集中处理终态授权。模型表达意图、某个工具返回成功、本地数据库提交成功，均不能单独代表业务任务已经完成。

进一步阅读[持久执行与恢复](../../agent-harness/durability-and-recovery.md)。

## 源码入口

- [src/harness/durable/run.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/durable/run.ts)
- [src/harness/durable/sqliteRunStore.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/durable/sqliteRunStore.ts)
- [src/harness/durable/actionRecovery.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/durable/actionRecovery.ts)
- [src/harness/durable/completionGate.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/durable/completionGate.ts)
- [src/harness/kernel/browserEffectReconciler.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/kernel/browserEffectReconciler.ts)
