---
title: "CLI 命令"
sidebar_position: 1
sources:
  - src/cli/cli.ts
  - src/cli/commands/runtimeCommands.ts
  - src/cli/commands/sessionCommands.ts
  - src/cli/commands/memoryCommands.ts
---

# CLI 命令

在 `npm start` 启动后的输入框中使用以下命令；它们不是 shell 命令。

| 命令 | 用途与注意事项 |
| --- | --- |
| `/permission` | 显示当前权限和可用级别 |
| `/permission default` | 收紧为所有写操作都需要确认 |
| `/permission accept-writes` | 普通写自动批准；放宽前会询问 |
| `/permission full-access` | 写操作自动批准；风险最高，放宽前会询问 |
| `/profile` | 查看保存浏览器登录态的目录 |
| `/profile <path>` | 修改 profile 配置；需要按提示关闭已有浏览器才能立即切换 |
| `/resume` | 选择恢复历史会话；不是默认自动续跑 |
| `/memory` / `/memory list` | 列出当前记忆 |
| `/memory sessions` | 列出可供提炼模板的历史会话 |
| `/memory template [session-id]` | 从会话提炼可复用模板 |
| `/memory forget <id>` | 删除指定记忆；先确认目标 ID |
| `/clear` | 停止使用当前模板；不清空整个会话或删除本地数据 |
| `exit` / `quit` | 退出 CLI |

普通文本会作为 Agent 指令处理。不要在 CLI 对话框中粘贴 npm 安装命令。

更完整的状态处理和交互提示以各命令模块为准；特别是恢复中的未决审批或副作用，不能只靠重新输入任务来安全地处理。

## 源码入口

- [src/cli/cli.ts](https://github.com/smallcjy/sellgent/blob/main/src/cli/cli.ts)
- [src/cli/commands/runtimeCommands.ts](https://github.com/smallcjy/sellgent/blob/main/src/cli/commands/runtimeCommands.ts)
- [src/cli/commands/sessionCommands.ts](https://github.com/smallcjy/sellgent/blob/main/src/cli/commands/sessionCommands.ts)
- [src/cli/commands/memoryCommands.ts](https://github.com/smallcjy/sellgent/blob/main/src/cli/commands/memoryCommands.ts)
