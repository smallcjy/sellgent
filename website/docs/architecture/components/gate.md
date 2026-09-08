---
title: "Gate：授权、复核与审计"
sidebar_position: 3
sources:
  - src/harness/gate/gate.ts
  - src/harness/gate/writeFlow.ts
  - src/harness/gate/credential.ts
  - src/harness/gate/refFreshness.ts
  - src/harness/gate/judge.ts
---

# Gate：授权、复核与审计

**职责：**把候选写入转换为可确认的变化，在批准后重新核对事实，签发单次执行凭据，并组织写后验证。

## 写入过程

1. 解析操作、目标及修改前后的值。
2. 根据权限和敏感性决定人工或自动批准。
3. 在真正执行前重新检查页面摘要、目标唯一性和写前状态。
4. 为本次执行签发凭据，记录动作开始，再交给 Channel。
5. 读取外部结果并判定是否达到本次操作的预期。

用户纠正目标或页面发生变化时，不能把原批准自动解释为对新目标的批准。

## 两种不同的对象

持久化审批记录保存“谁在何时同意了什么”。运行时凭据则是进程内的单次执行授权。这两个对象不能互换；恢复审批记录不等于可以复用旧凭据。

凭据的品牌与消费状态限制正常调用路径，但它不是密码学令牌，也不是抵御任意本地代码的完整安全隔离。当前凭据工厂的模块导出仍需结合代码调用边界理解。

## 剩余风险

浏览器页面和远端系统无法与本地审批记录组成同一个事务。批准后复核缩小竞态窗口，不等于消除所有竞态。

此模块变更必须走 guard-change，并阅读仓库 invariant 清单。文档站的编译通过不能替代一次真实写入与外部验证。

## 源码入口

- [src/harness/gate/gate.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/gate/gate.ts)
- [src/harness/gate/writeFlow.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/gate/writeFlow.ts)
- [src/harness/gate/credential.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/gate/credential.ts)
- [src/harness/gate/refFreshness.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/gate/refFreshness.ts)
- [src/harness/gate/judge.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/gate/judge.ts)
