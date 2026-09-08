# Sellgent

**用自然语言操作真实网站后台：读取直接进行，改动由统一入口管控，结果从页面回读。**

Sellgent 是一个本地运行的浏览器 agent CLI。你告诉它想完成什么，它会观察页面、寻找目标并执行多步任务；不需要编写 selector、脚本或工作流。

> 当前状态：可从源码运行的早期 CLI，仍在持续演进；尚无桌面或网页 UI，也未声明公开许可。

[快速开始](#快速开始) · [安全边界](#安全边界) · [日常使用](#日常使用) · [开发](#开发)

开发者文档站源码位于 [website/](website/README.md)，包含组件架构、Agent Harness 工程与设计记录。运行 `npm --prefix website ci`、`npm --prefix website start` 可在本地阅读；发布流程见 [部署文档](website/docs/developer-guide/publishing.md)。

## 先跑一次

下面来自当前版本的一次真实只读运行，省略了 spinner、ANSI 控制字符和 evidence ID：

```text
You
Open https://example.com and tell me the page title. Do not modify anything.

Sellgent
✓ Open example.com to read the page title  open
✓ Read the page title  get
The page title is Example Domain.
```

打开页面、读取内容和观察结构不需要确认。任务涉及可能改变页面状态的操作时，Sellgent 会先显示目标和动作；在默认权限下，只有得到批准才会继续。

## 它有什么不同

- **描述结果，不描述点击步骤。** 用商品名、SKU、订单号和字段名表达任务，不用 XPath、坐标或固定流程。
- **所有改动共用一个 gate。** skill、记忆和模型判断都不能绕过它；批准是一次性的，并绑定当时的目标与页面状态。
- **模型说“完成了”不算完成。** Sellgent 会重新读取页面，以实际结果判断成功、失败或状态未知。
- **浏览器是唯一执行通道。** 模型不能借浏览器任务调用通用 shell，也不能把浏览器参数拼成 shell 字符串。

Sellgent 关注的不是“agent 能不能点击”，而是普通人能不能把真实账号交给它，并在事后知道改了什么、由谁批准、结果是否生效。

## 快速开始

### 准备环境

需要：

- Node.js 22 或更高版本；
- 一个兼容 OpenAI Chat Completions 接口的模型服务；
- Chrome，或由 `agent-browser` 安装的 Chrome for Testing。

安装浏览器命令行：

```bash
npm install -g agent-browser
agent-browser install
```

Linux 缺少浏览器系统依赖时，运行 `agent-browser install --with-deps`。

### 安装与配置

```bash
git clone https://github.com/smallcjy/sellgent.git
cd sellgent
npm ci
cp .env.example .env
```

Windows PowerShell 使用 `Copy-Item .env.example .env`。

在 `.env` 中填写三个必需变量：

```env
LLM_API_KEY=your-api-key
LLM_BASE_URL=https://your-provider.example/v1
LLM_MODEL=your-model
```

全部可选项见 [`.env.example`](.env.example)。Embedding 和 rerank 默认关闭，不是基础浏览器任务的前置条件。

### 启动

```bash
npm start
```

看到 `Say it. It clicks.` 后，输入：

```text
Open https://example.com and tell me the page title. Do not modify anything.
```

正常情况下会返回 `Example Domain`。Sellgent 只在任务需要时启动浏览器。

第一次使用真实账号时，建议在 `.env` 中设置：

```env
BROWSER_HEADED=true
PERMISSION_LEVEL=default
```

## 怎样下达任务

给出起点、业务对象、准确结果和边界即可。例如：

```text
在商品后台找到 SKU A-1042，把库存改为 30，只保存草稿，不要发布；
如果有多个 A-1042，先列出来让我选。
```

```text
进入订单 20260812001，整理收件信息和商品明细；不要发货。
```

不要提供密码、API key、验证码或 cookie；需要登录时，在可见浏览器中手动完成。

## 安全边界

| 操作 | 默认行为 |
| --- | --- |
| 打开页面、读取内容、观察结构 | 直接执行 |
| 填写、选择、上传、提交，以及可能改变页面状态的点击 | 显示目标和动作，逐次询问 |
| 支付、删除、凭证和验证码操作 | 要求输入完整的 `confirm` |

部分纯导航点击目前也可能进入 gate；Sellgent 正在继续改进对点击意图的区分。宁可多问一次，也不会让未识别的新动作静默绕过 gate。

用 `/permission` 查看当前级别，用 `/permission <level>` 切换：

| 级别 | 行为 | 建议用途 |
| --- | --- | --- |
| `default` | 每个页面改动都询问；敏感操作要求 `confirm`。 | 真实账号和首次任务。 |
| `accept-writes` | 普通改动自动执行；敏感操作仍要求 `confirm`。 | 已验证、可恢复的重复任务。 |
| `full-access` | 所有改动自动执行，包括敏感操作。 | 仅限隔离测试账号。 |

放宽权限本身需要确认；自动批准仍经过 gate、写入操作记录并执行结果核验。不要在生产账号或不可恢复的数据上使用 `full-access`。

更完整的产品约束见 [PRODUCT.md](PRODUCT.md)，安全不变量见 [doc/INVARIANTS.md](doc/INVARIANTS.md)。

## 日常使用

Sellgent 默认把浏览器身份保存在 `.sellgent/chrome-profile/`。用可见浏览器登录一次后，后续任务会继续使用该 profile；同一 profile 不要同时交给两个浏览器进程。

每次启动都会创建新对话，不会静默恢复旧上下文。需要继续历史任务时使用 `/resume`。成功任务可以保存为模板；模板只减少重复探索，不会改变权限或绕过确认。

| 命令 | 作用 |
| --- | --- |
| `/permission [level]` | 查看或调整确认级别。 |
| `/profile [path]` | 查看或切换浏览器身份。 |
| `/resume` | 选择历史会话继续。 |
| `/memory` | 查看已保存记忆。 |
| `/memory template [session-id]` | 从当前或历史会话创建模板。 |
| `/memory forget <id>` | 删除指定记忆。 |
| `/clear` | 停止使用当前模板。 |
| `exit` / `quit` | 退出 Sellgent。 |

本地数据默认写入：

| 路径 | 内容 |
| --- | --- |
| `.env` | 模型凭证和运行配置。 |
| `.sellgent/chrome-profile/` | 浏览器登录状态与 cookie。 |
| `sessions/` | 会话、运行状态和终端输入历史。 |
| `logs/operations.jsonl` | 浏览器操作、批准方式和验证结果。 |
| `memory/` | 记忆、模板、知识文档和本地索引。 |

这些路径默认被 Git 忽略，但内容不会自动脱敏。共享日志或会话文件前，请先检查业务数据和个人信息。

## 当前边界

- 只有本地 CLI，没有桌面或网页 UI。
- 不提供固定步骤的工作流 DSL，也不要求用户预先编写 skill。
- 核心不包含电商平台业务逻辑；电商是第一个场景，不是运行依赖。
- LLM HTTP transport、浏览器底层驱动和终端行编辑复用现有实现。

## 开发

Sellgent 的自建部分分为四层：

| 层 | 职责 |
| --- | --- |
| Channel | 只执行浏览器命令，不接受 shell 字符串。 |
| Perception | 把页面整理成模型可读取的事实。 |
| Gate | 识别页面改动、请求确认并签发一次性批准。 |
| Kernel | 驱动任务循环、核验结果并归因失败。 |

开始修改前请先阅读 [PRODUCT.md](PRODUCT.md) 和 [AGENTS.md](AGENTS.md)。完成一次变更至少运行：

```bash
npm run typecheck
npm run samples
```

问题与反馈请提交到 [GitHub Issues](https://github.com/smallcjy/sellgent/issues)。

## License

本仓库当前未声明公开许可。查看、分发或复用代码前，请先与维护者确认授权范围。
