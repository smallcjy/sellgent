---
title: "Channel：受限浏览器执行"
sidebar_position: 1
sources:
  - src/harness/channel/channel.ts
  - src/harness/channel/exec.ts
  - src/harness/channel/verbs.ts
  - samples/channel/verbs.samples.ts
---

# Channel：受限浏览器执行

**职责：**把经过允许的操作交给浏览器执行，并保留结果。它不运行模型任意指定的本地程序。

## 执行边界

底层以 argv 数组调用浏览器程序，而不是 shell 字符串。分类器区分 `read`、`write` 和 `unclassified`，并对部分子命令进一步分类。

- 允许的读取可以进入只读路径。
- 写入需要有效、尚未使用的批准凭据。
- 未分类命令拒绝执行，不能自动归入“只读”。

这里的 `read` 包含导航等行为，并不意味着浏览器状态绝对不变，也不是对远端网站所有业务语义的形式化证明。

## 单次凭据消费

Channel 在写入前检查并消费凭据。普通写入的目标和页面复核由 Gate 负责，不能误写成“Channel 会独立完成所有目标验证”。

固定页面程序有单独的受控执行入口，主要服务 Capability。它不是对模型开放任意 `eval` 的通道。

## 修改时关注

浏览器上游增加命令后，先判断它是否可能产生写效果，再调整分类和样本。仅因为上游支持就直接透传，会改变本产品的权限边界。

运行 `npm run samples` 可检查当前分类样本；真实浏览器操作仍是确认行为的必要环节。

## 源码入口

- [src/harness/channel/channel.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/channel/channel.ts)
- [src/harness/channel/exec.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/channel/exec.ts)
- [src/harness/channel/verbs.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/channel/verbs.ts)
- [samples/channel/verbs.samples.ts](https://github.com/smallcjy/sellgent/blob/main/samples/channel/verbs.samples.ts)
