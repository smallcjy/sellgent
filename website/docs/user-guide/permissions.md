---
title: "权限与确认"
sidebar_position: 1
sources:
  - src/cli/commands/runtimeCommands.ts
  - src/harness/gate/writeFlow.ts
  - src/runtime/config/config.ts
---

# 权限与确认

权限级别决定何时需要人工确认，不决定是否经过 Gate。

| 级别 | 普通写操作 | 敏感写操作 |
| --- | --- | --- |
| `default` | 人工确认 | 强确认 |
| `accept-writes` | 自动批准 | 强确认 |
| `full-access` | 自动批准 | 自动批准 |

初次使用保持 `default`。运行中输入 `/permission` 查看当前级别；`/permission default` 收紧权限。放宽权限会额外询问，收紧权限可以立即生效。不要为了绕过定位失败或验证失败而放宽权限。

## 确认什么

检查目标对象、字段、修改前后值，而不是仅看模型的解释。如果目标不对，输入纠正；敏感操作按提示输入完整确认词。一次确认不是整轮任务的无限授权。

批准之后，Gate 会再次检查页面与目标。页面改变、定位不唯一或写前事实不匹配时，原批准不能直接用于新的目标。失败后应重新观察，不能把旧 ref 当成永久定位器。

## 自动批准不等于跳过安全门

自动批准仍经过写操作流程、凭据消费与审计。但它减少了人的判断机会：尤其是 `full-access`，不要把它理解为“同等风险、少几次弹窗”。

浏览器中的 Cookie、登录态和页面内容仍然是敏感数据。权限级别不是数据脱敏设置，也不是隔离不可信本地插件的沙箱。

## 源码入口

- [src/cli/commands/runtimeCommands.ts](https://github.com/smallcjy/sellgent/blob/main/src/cli/commands/runtimeCommands.ts)
- [src/harness/gate/writeFlow.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/gate/writeFlow.ts)
- [src/runtime/config/config.ts](https://github.com/smallcjy/sellgent/blob/main/src/runtime/config/config.ts)
