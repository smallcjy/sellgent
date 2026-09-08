---
title: "Capability 扩展入口"
sidebar_position: 1
sources:
  - src/harness/capability/sdk/types.ts
  - src/harness/capability/host/runtime.ts
  - src/harness/capability/host/manager.ts
  - src/harness/artifact-store/capabilityRegistry.ts
---

# Capability 扩展入口

Capability 用稳定的语义操作表达特定页面或领域能力。它不是给模型增加任意代码执行工具。

## 先选择正确的边界

| 类型 | 适用情况 | 约束 |
| --- | --- | --- |
| Domain | 无浏览器副作用的确定性读取或计算 | 只允许 `read`，没有页面 activation |
| Page | 依赖当前页面的读取或写入 | URL 只是候选筛选，还需要只读 probe 与断言 |
| Page composite-write | 一次业务意图涉及多处页面变化 | 生成变更清单，由共享 Gate 审批和复核 |

Page 插件获得受限的运行端口，不获得普通 Channel write。插件包中的固定程序参与内容指纹；恢复时不能静默把旧操作换成新版实现。

## 推荐开发顺序

1. 写清楚成功时能从页面读回的事实，以及失败时不能继续的条件。
2. 从只读操作开始：定义输入 schema、英文操作说明和进度文本。
3. 对 Page 类型定义 probe 与确定性断言，避免仅靠 URL 激活。
4. 若需要写入，设计稳定目标身份、修改前后值与读回方式，再接 composite-write。
5. 对照 Host 与 Artifact Store 的实际加载契约验证安装和激活；不要只验证 TypeScript 类型能通过。

这是一份源码导读，不是已经发布的稳定 SDK 教程。当前不提供未经运行验证的插件复制模板；具体导出和包资源契约以链接中的实现为准。

## 常见错误

- 使用临时 `@ref` 作为跨审批或恢复的目标身份。
- 把浏览器副作用声明为 `read`，以避免确认。
- 只更新 prompt，不更新参与指纹的实现资源。
- 把插件返回的“成功”当成共享终态的充分证明。

参考[Capability 组件](../architecture/components/capability.md)和[授权与副作用](../agent-harness/approval-and-effects.md)。

## 源码入口

- [src/harness/capability/sdk/types.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/capability/sdk/types.ts)
- [src/harness/capability/host/runtime.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/capability/host/runtime.ts)
- [src/harness/capability/host/manager.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/capability/host/manager.ts)
- [src/harness/artifact-store/capabilityRegistry.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/artifact-store/capabilityRegistry.ts)
