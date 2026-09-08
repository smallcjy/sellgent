---
title: "Capability：渐进披露的语义能力"
sidebar_position: 8
sources:
  - src/harness/capability/sdk/types.ts
  - src/harness/capability/host/manager.ts
  - src/harness/capability/host/runtime.ts
  - src/harness/artifact-store/capabilityRegistry.ts
---

# Capability：渐进披露的语义能力

**职责：**把特定页面或领域的操作收敛为模型可理解的语义接口，并明确它们的资源和副作用边界。

## 三个组成部分

- **SDK 契约**：区分 Page 与 Domain、定义操作 schema、效果类型与变更目标。
- **Host**：管理页面激活、输入验证、运行与共享 Gate 的连接。
- **Artifact Store**：加载安装包及固定资源，提供内容绑定的身份和指纹。

这不是三个任意互换的插件层。类型描述不执行代码；Host 不应自行生成绕过 Artifact Store 的实现资源。

## 激活与指纹

Page 能力的 URL pattern 只缩小候选范围，实际激活还需要只读探测和断言。Domain 能力不依赖浏览器 activation，只能表达无浏览器副作用的确定性读取。

包内容指纹用于绑定实际执行的实现。持久动作恢复时，不能仅因为插件 ID 相同就接受内容已经变更的操作。

## 复合写

Page 写入使用 `composite-write`，先生成可展示、可持久绑定的变更目标，再由共享 Gate 处理授权。批准的是具体目标与变化，不是“任意运行一次插件”。

扩展前阅读[开发入口](../../guides/capability-development.md)。当前插件执行边界不能被表述为对任意不可信本地代码的安全沙箱。

## 源码入口

- [src/harness/capability/sdk/types.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/capability/sdk/types.ts)
- [src/harness/capability/host/manager.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/capability/host/manager.ts)
- [src/harness/capability/host/runtime.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/capability/host/runtime.ts)
- [src/harness/artifact-store/capabilityRegistry.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/artifact-store/capabilityRegistry.ts)
