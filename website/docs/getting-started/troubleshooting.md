---
title: "排障指南"
sidebar_position: 2
sources:
  - src/runtime/config/config.ts
  - src/harness/channel/binary.ts
  - src/runtime/llm/retry.ts
  - src/cli/cli.ts
---

# 排障指南

按失败发生的位置排查，不要把所有失败都归因于模型。

## CLI 尚未启动

先确认 Node 版本和依赖安装完成。检查 `.env` 的三个基础必填项；开启 Embedding、Rerank 或费用限制时，检查它们的配套配置。变量的示例集中在[环境变量](../reference/environment.mdx)。

若遇到 `node:sqlite` 相关运行时错误，先确认实际运行的 Node 版本，优先使用较新的 Node 22 补丁版本或更新版本。

## 找不到浏览器或无法启动

确认 `agent-browser` 能在当前终端被找到，并已执行 `agent-browser install`。若不在 PATH，使用 `BROWSER_CLI_PATH` 指定可执行文件。不要把它设为带 shell 参数的字符串。

同一 profile 不要被多个进程同时使用。需要登录或观察错误时设置 `BROWSER_HEADED=true`，在浏览器内手动登录。

## 模型请求失败

区分认证失败、接口不兼容、服务限流、超时。核对服务商的地址、模型名及工具调用支持，不要在 Issue 中粘贴密钥。扩大超时不能修复错误的凭据或请求协议。

重试传输请求与重试浏览器写入是两回事。前者的重试策略不能直接用于已经可能产生副作用的后者。

## 写操作被拒绝或验证失败

重新观察目标，确认页面、账户和对象正确；不要重复使用过期 ref。未知命令被拒绝是当前分类边界，不应该通过提高权限来绕过。

如果浏览器可能已经执行，但没有取得结果，先核实外部状态，再决定恢复。不要直接重发原写入。

## 报告问题

提供版本或 commit、Node 版本、任务的最小脱敏描述、失败阶段和可复现步骤。日志只提供必要片段，人工移除账户、页面数据、路径和凭据。

## 源码入口

- [src/runtime/config/config.ts](https://github.com/smallcjy/sellgent/blob/main/src/runtime/config/config.ts)
- [src/harness/channel/binary.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/channel/binary.ts)
- [src/runtime/llm/retry.ts](https://github.com/smallcjy/sellgent/blob/main/src/runtime/llm/retry.ts)
- [src/cli/cli.ts](https://github.com/smallcjy/sellgent/blob/main/src/cli/cli.ts)
