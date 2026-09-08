---
title: "架构总览"
sidebar_position: 1
sources:
  - PRODUCT.md
  - src/index.ts
  - src/harness/kernel/loop.ts
  - src/harness/channel/verbs.ts
  - src/harness/kernel/tools.ts
---

# 架构总览

Sellgent 的产品架构有四层：Channel、Perception、Gate 和 Kernel。当前源码还将会话、持久执行状态、记忆检索和 Capability 拆成独立的支撑模块。

```mermaid
flowchart TD
  CLI["CLI / 用户意图"] --> K["Kernel · 决策与调度"]
  K --> P["Perception · 页面事实与目标"]
  K --> G["Gate · 写前确认与复核"]
  K -->|允许的读取| C["Channel · 浏览器执行"]
  G -->|单次凭据| C
  P --> C
  C --> B["agent-browser / 浏览器"]
```

这是职责图，不是每个函数调用的完整时序。一次写操作的细节见[写入授权链路](../agent-harness/approval-and-effects.md)。

## 组件地图

| 模块 | 它拥有的事情 | 不应混淆的边界 |
| --- | --- | --- |
| [Channel](components/channel.md) | 执行浏览器 argv、分类与凭据消费 | 不是通用 shell |
| [Perception](components/perception.md) | 页面事实、语义目标与读回 | DOM ref 不是永久身份 |
| [Gate](components/gate.md) | 风险判断、确认、重新校验与写入 | 模型意图不是授权 |
| [Kernel](components/kernel.md) | 模型回合、工具调度、完成判定 | 一句话“完成了”不是终态证据 |
| [Session](components/session.md) | 完整历史与有限上下文视图 | 裁剪视图不等于删除原始历史 |
| [Durable](components/durable.md) | Run、Action、审批和恢复状态 | 恢复不等于重复执行 |
| [Memory](components/memory.md) | 来源数据、索引、检索证据 | 排名高不等于页面事实 |
| [Capability](components/capability.md) | 按需暴露的语义能力与固定程序 | 插件不能自行替代共享 Gate |

## 当前实现与产品目标

本文以源码描述当前行为。`PRODUCT.md` 定义产品方向，但其中部分描述尚未与代码完全对齐：

- **未知命令**：当前 `classifyVerb` 可以返回 `unclassified`，此类命令会被拒绝；不能按产品文档中的旧描述理解为“未知默认只读”。
- **模型工具面**：当前既有接收浏览器 argv 的 `browser`，也有语义化的 `browser_capability`；“模型只操作语义工具”不是当前全面实现的保证。
- **审批与外部页面**：批准后有重新校验，但浏览器与远端业务系统不是同一个事务。不能声称页面在审批到写入之间绝对不可能发生变化。

组件文档应明确这些边界，而不是把设计愿景改写成已实现功能。

## 源码入口

- [PRODUCT.md](https://github.com/smallcjy/sellgent/blob/main/PRODUCT.md)
- [src/index.ts](https://github.com/smallcjy/sellgent/blob/main/src/index.ts)
- [src/harness/kernel/loop.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/kernel/loop.ts)
- [src/harness/channel/verbs.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/channel/verbs.ts)
- [src/harness/kernel/tools.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/kernel/tools.ts)
