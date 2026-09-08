---
title: "浏览器、登录与会话"
sidebar_position: 2
sources:
  - src/index.ts
  - src/cli/commands/sessionCommands.ts
  - src/cli/commands/runtimeCommands.ts
  - src/harness/session/jsonlSessionStore.ts
---

# 浏览器、登录与会话

浏览器登录态与 Agent 会话是两种不同的数据：profile 保存浏览器状态；会话保存对话和执行上下文。恢复其中一个不等于恢复另一个。

## 首次登录

设置 `BROWSER_HEADED=true`，启动后让 Sellgent 打开目标网站，然后在可见浏览器内手动登录。不要把密码或验证码作为文档示例、公共任务记录或日志附件。

默认 profile 在 `.sellgent/chrome-profile/`。同一目录不能由多个浏览器进程同时占用。使用 `/profile` 查看当前路径，切换路径时按 CLI 提示处理已打开的浏览器。

## 会话恢复

正常启动会创建新会话。`/resume` 是显式恢复入口，不代表所有历史任务会在启动时自动继续。

恢复对话不是把最后一句指令再执行一遍。持久 Run 中可能有未决审批、已发出的动作或等待确认的结果。特别是写操作，应依据[恢复机制](../agent-harness/durability-and-recovery.md)确认是否已经产生外部效果。

## 本地数据

| 数据 | 典型位置 | 注意事项 |
| --- | --- | --- |
| 浏览器 profile | `.sellgent/chrome-profile/` | 包含登录态和 Cookie |
| 会话 | `sessions/` | 可能包含任务与页面内容 |
| Run 状态 | `sessions/run-state.sqlite` | 不是普通聊天备份 |
| 记忆与检索数据 | `memory/` | 可能包含账户相关经验与知识 |
| 操作日志 | `logs/` | 不能假定完整脱敏 |

实际路径可能被环境配置覆盖。退出、停用模板和忘记一条记忆均不是“删除所有数据”的同义词。

## 源码入口

- [src/index.ts](https://github.com/smallcjy/sellgent/blob/main/src/index.ts)
- [src/cli/commands/sessionCommands.ts](https://github.com/smallcjy/sellgent/blob/main/src/cli/commands/sessionCommands.ts)
- [src/cli/commands/runtimeCommands.ts](https://github.com/smallcjy/sellgent/blob/main/src/cli/commands/runtimeCommands.ts)
- [src/harness/session/jsonlSessionStore.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/session/jsonlSessionStore.ts)
