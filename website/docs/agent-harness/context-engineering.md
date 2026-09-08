---
title: "上下文工程：保留证据而非堆积历史"
sidebar_position: 3
sources:
  - src/harness/session/contextPacking.ts
  - src/harness/session/observationLifecycle.ts
  - src/harness/session/tokenEstimate.ts
---

# 上下文工程：保留证据而非堆积历史

上下文工程首先是信息生命周期设计，然后才是 token 优化。

## 把信息分成不同寿命

当前用户目标与系统规则相对稳定；页面 snapshot 和 ref 很快过期；写入审批与结果则需要追溯。把它们当成同一种聊天文本裁剪，会丢失不同层面的正确性。

Sellgent 采用完整历史与模型视图分离：对旧的大型观察做受控折叠，再打包当前请求。

## 预算分配

输入空间由上下文窗口减去输出预留得到。必要的协议和当前回合先占用空间，能力说明、检索证据和旧回合在剩余预算中竞争。

必须完整保留的内容不能为了凑预算而截成半段；必要内容超限时明确失败。否则请求可能看起来更短，却在语义上或工具协议上无效。

## 如何判断改进

至少比较四种信号：模型输入大小、过期定位使用情况、为恢复事实而新增的观察次数，以及实际任务结果。

不要只以 token 更少为成功标准。过早折叠可能迫使 Agent 重新读取；保留过多旧观察则可能使它混用页面状态。

[旧观察生命周期案例](../engineering-notes/observation-lifecycle.md)给出当前实现的具体边界。

## 源码入口

- [src/harness/session/contextPacking.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/session/contextPacking.ts)
- [src/harness/session/observationLifecycle.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/session/observationLifecycle.ts)
- [src/harness/session/tokenEstimate.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/session/tokenEstimate.ts)
