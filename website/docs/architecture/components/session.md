---
title: "Session：历史与模型视图"
sidebar_position: 5
sources:
  - src/harness/session/session.ts
  - src/harness/session/jsonlSessionStore.ts
  - src/harness/session/contextPacking.ts
  - src/harness/session/observationLifecycle.ts
  - src/harness/session/historyRepair.ts
---

# Session：历史与模型视图

**职责：**保存对话历史，并为每次模型请求构造可用的有限上下文。

## 两份不同的表示

完整历史用于追溯和恢复；模型视图用于当前推理。旧观察在视图中折叠，不意味着从持久记录中删除。

打包过程需要同时满足上下文预算和工具协议约束。不能保留工具结果却丢掉对应调用，也不能把必须完整提供的模板切成半段。

## 当前优先级

`contextPacking.ts` 先处理观察生命周期与过期任务证据，再安排当前回合、必要系统信息、工具与恢复相关内容。可选能力说明、记忆和旧回合竞争剩余空间。

如果强制内容本身放不下，会抛出 `ContextBudgetError`；它不是无条件裁剪到模型窗口以内的压缩器。

## 估算与真实计费

本地 token 估算用于打包，不是服务商账单的权威来源。任务预算中的 provider token 使用量与上下文估算属于不同信号。

进一步阅读[上下文工程](../../agent-harness/context-engineering.md)，以及[旧观察案例](../../engineering-notes/observation-lifecycle.md)。

## 源码入口

- [src/harness/session/session.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/session/session.ts)
- [src/harness/session/jsonlSessionStore.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/session/jsonlSessionStore.ts)
- [src/harness/session/contextPacking.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/session/contextPacking.ts)
- [src/harness/session/observationLifecycle.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/session/observationLifecycle.ts)
- [src/harness/session/historyRepair.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/session/historyRepair.ts)
