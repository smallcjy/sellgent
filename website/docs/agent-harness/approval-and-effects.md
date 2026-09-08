---
title: "授权与副作用"
sidebar_position: 4
sources:
  - src/harness/gate/writeFlow.ts
  - src/harness/gate/credential.ts
  - src/harness/channel/channel.ts
  - src/harness/durable/actionEffect.ts
---

# 授权与副作用

授权解决“谁允许”，验证解决“发生了什么”。两者都不能由模型一句自述代替。

```mermaid
sequenceDiagram
  participant K as Kernel
  participant G as Gate
  participant U as 用户 / 权限策略
  participant C as Channel
  participant B as 浏览器
  K->>G: 候选写入
  G->>B: 检查目标与写前事实
  G->>U: 展示具体变化
  U-->>G: 批准或纠正
  G->>B: 批准后重新校验
  G->>C: 单次凭据 + 写入
  C->>C: 检查并消费凭据
  C->>B: 执行动作
  G->>B: 读取结果并验证
  G-->>K: 有证据的结果 / 拒绝 / 失败
```

图中省略持久状态提交的细节；不要把它当成浏览器与数据库共享一个事务的证明。

## 批准应绑定什么

绑定目标身份、页面状态、修改前后值和批准来源。否则“允许修改这个价格”可能被错误复用成“允许修改任意价格”。

单次凭据限制重复消费；批准后复核限制陈旧状态；持久动作记录帮助中断恢复。这些机制解决不同问题，不能只实现其中一个就宣称写入安全。

## 遇到不确定效果

传输错误不证明没有发生写入。浏览器可能已完成提交，但结果未返回。此时应该核实外部事实，而不是无条件重试。

对高风险业务，实际验证点必须与业务效果一致。例如输入框值改变，不等于订单已成功提交。

## 源码入口

- [src/harness/gate/writeFlow.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/gate/writeFlow.ts)
- [src/harness/gate/credential.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/gate/credential.ts)
- [src/harness/channel/channel.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/channel/channel.ts)
- [src/harness/durable/actionEffect.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/durable/actionEffect.ts)
