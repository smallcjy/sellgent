---
title: "快速上手"
sidebar_position: 1
sources:
  - README.md
  - .env.example
  - src/index.ts
---

# 快速上手

目标：在本地启动 Sellgent，让它打开公开网页并读出标题。第一次运行先做只读任务，不连接生产业务操作。

## 安装

需要 Node.js 22 或更新版本、npm，以及可安装 Chromium 的环境。在终端执行：

```bash
git clone https://github.com/smallcjy/sellgent.git
cd sellgent
npm ci
npm install -g agent-browser
agent-browser install
cp .env.example .env
```

编辑本地 `.env`，填写自己的模型服务配置：

```dotenv
LLM_API_KEY=replace-with-your-api-key
LLM_BASE_URL=https://your-provider.example/v1
LLM_MODEL=your-model-name
BROWSER_HEADED=true
PERMISSION_LEVEL=default
```

上面的地址和模型名是占位符，需要替换为兼容接口的实际值。`BROWSER_HEADED=true` 便于观察浏览器；它不是基础启动必填项。不要提交 `.env`。

## 第一个任务

```bash
npm start
```

在 CLI 输入：

```text
Open https://example.com and tell me the page title. Do not modify anything.
```

成功应当来自实际页面读取，标题为 `Example Domain`，没有业务写入。只看到 CLI 启动横幅并不等于任务成功。

## 下一步

- 需要登录自己的账户：阅读[浏览器与会话](../user-guide/browser-and-sessions.md)。
- 准备执行写操作：先理解[权限与确认](../user-guide/permissions.md)。
- 想理解内部实现：从[架构总览](../architecture/overview.md)开始。
- 启动失败：按[排障指南](./troubleshooting.md)区分配置、浏览器与模型问题。

Sellgent 当前主要入口是本地 CLI。文档站是静态资料站，不运行 Agent，也不存储你的模型密钥。

## 源码入口

- [README.md](https://github.com/smallcjy/sellgent/blob/main/README.md)
- [.env.example](https://github.com/smallcjy/sellgent/blob/main/.env.example)
- [src/index.ts](https://github.com/smallcjy/sellgent/blob/main/src/index.ts)
