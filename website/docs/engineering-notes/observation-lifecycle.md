---
title: "案例：旧页面观察应该如何退出上下文"
sidebar_position: 1
sources:
  - src/harness/session/observationLifecycle.ts
  - src/harness/session/contextPacking.ts
  - samples/session/observationKey.samples.ts
---

# 案例：旧页面观察应该如何退出上下文

**性质：源码分析与可重复样本，不是性能基准报告。**

## 问题

浏览器 Agent 连续读取页面时，会积累多份大型 snapshot。如果全部保留，模型可能同时看到过期 ref 和当前 ref；如果粗暴删除工具消息，又会破坏调用与结果配对。

问题因此不是“少放一些 token”，而是：如何降低旧观察的权重，同时保留协议和解释历史所需的信息？

## 当前处理

`observationLifecycle.ts` 根据命令类别、子命令和目标识别可替换的观察。已识别形态中的较大旧观察可以被占位说明折叠；占位内容提醒模型旧 ref 已过时。写操作、小输出与未识别形态不被同样处理。

这一步修改的是发给模型的副本，不是原始会话记录。后续上下文打包仍需要保留系统指令和工具消息配对，并检查强制内容是否超预算。

## 如何复查

```bash
npm run samples
npm run typecheck
```

样本中的 observation key 检查可以覆盖命令归一化的一部分。要判断上下文效果，还需在真实任务中比较：输入体积、旧 ref 误用、重新观察次数，以及最终任务结果。这里没有宣称某个百分比的 token 节省或成功率提升。

## 可迁移结论与边界

可以借鉴“完整事件记录”和“模型工作视图”分离。不能直接把 Sellgent 的命令 key 规则复制到另一种工具协议：先确定什么算同一对象的新观察，以及哪些内容是不可丢失的执行证据。

继续阅读[上下文工程](../agent-harness/context-engineering.md)。

## 源码入口

- [src/harness/session/observationLifecycle.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/session/observationLifecycle.ts)
- [src/harness/session/contextPacking.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/session/contextPacking.ts)
- [samples/session/observationKey.samples.ts](https://github.com/smallcjy/sellgent/blob/main/samples/session/observationKey.samples.ts)
