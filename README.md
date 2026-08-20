# Sellgent

**说清楚目标，Sellgent 就在真实浏览器里替你完成：改动前让你确认，完成后从页面核验。**

Sellgent 是一个本地运行的浏览器 agent CLI，面向需要操作网站后台、但不想编写脚本或配置工作流的人。它会观察页面、寻找目标、执行多步任务，并把所有会改变页面的动作交给同一个确认入口。

> 当前状态：可从源码运行的本地 CLI，仍在持续演进；暂未提供桌面或网页 UI，也未声明公开许可。

## 先看一次真实运行

输入一个目标，而不是点击步骤：

```text
You
Open https://example.com and tell me the page title. Do not modify anything.

Sellgent
✓ Open example.com to read the page title
✓ Read the page title
The page title is "Example Domain".
```

只读操作会直接完成。任务需要改动页面时，Sellgent 会先解析真实目标，再显示类似下面的确认卡：

```text
Confirmation required
Update the product price

Action   fill
Target   price for SKU A-1042
Change   99  →  89

› Approve? [y/N]
```

输入 `y` 批准，输入 `n` 拒绝；如果对象或数值不对，也可以直接输入一句纠正。支付、删除、凭证和验证码等敏感操作必须输入完整的 `confirm`。

## 它解决什么问题

传统自动化通常要求你提前知道 selector、点击顺序和页面结构。Sellgent 只要求你描述业务目标：

- **用人能识别的对象工作**：商品名、SKU、订单号、字段名，而不是 XPath 或坐标。
- **读取和改动分开治理**：浏览、查找、翻页不打断；写入进入统一 gate。
- **批准绑定当时的页面**：目标或页面状态在批准后变化，旧批准不会继续生效。
- **结果来自页面回读**：模型说“完成了”不算完成，页面上的结果才算。

核心循环很短：

```text
观察页面 → 选择动作 → 写操作确认 → 执行 → 回读页面 → 判断是否完成
```

## 快速开始

### 1. 准备环境

你需要：

- Node.js 22 或更高版本。
- 一个兼容 OpenAI Chat Completions 接口的模型服务，以及 API key、base URL 和模型名。
- Chrome，或由 [`agent-browser`](https://github.com/vercel-labs/agent-browser) 安装的 Chrome for Testing。

安装浏览器命令行：

```bash
npm install -g agent-browser
agent-browser install
```

Linux 缺少浏览器系统依赖时，改用：

```bash
agent-browser install --with-deps
```

### 2. 安装 Sellgent

```bash
git clone https://github.com/smallcjy/sellgent.git
cd sellgent
npm ci
```

### 3. 配置模型

macOS / Linux：

```bash
cp .env.example .env
```

Windows PowerShell：

```powershell
Copy-Item .env.example .env
```

至少填写：

```env
LLM_API_KEY=your-api-key
LLM_BASE_URL=https://your-provider.example/v1
LLM_MODEL=your-model
```

第一次使用真实账号时，建议同时开启可见浏览器和逐次确认：

```env
BROWSER_HEADED=true
PERMISSION_LEVEL=default
```

全部可选项及说明见 [`.env.example`](.env.example)。Embedding 和 rerank 默认关闭，不是基础浏览器任务的前置条件。

### 4. 启动并完成第一个任务

```bash
npm start
```

看到 `Say it. It clicks.` 后输入：

```text
Open https://example.com and tell me the page title. Do not modify anything.
```

正常情况下，Sellgent 会返回页面标题 `Example Domain`。

Sellgent 只会在任务需要时启动浏览器。

## 如何描述任务

一条可靠的指令通常包含四件事：

1. **从哪里开始**：网址、页面名称，或当前页面。
2. **操作哪个对象**：商品名、SKU、订单号等稳定标识。
3. **想得到什么结果**：读取哪些字段，或改成什么准确值。
4. **边界是什么**：只读、不要提交、只保存草稿、遇到重名先询问等。

例如：

```text
在商品后台找到 SKU A-1042，把库存改为 30，只保存草稿，不要发布；
如果有多个 A-1042，先列出来让我选。
```

```text
进入订单 20260812001，整理收件信息和商品明细；不要发货。
```

不需要告诉 Sellgent selector、XPath、坐标或点击顺序。

## 权限与安全边界

用 `/permission` 查看当前级别，用 `/permission <level>` 切换：

| 级别 | 执行前行为 | 适用场景 |
| --- | --- | --- |
| `default` | 每个写操作都询问；敏感操作要求输入 `confirm`。 | 真实账号、首次任务、重要数据。 |
| `accept-writes` | 普通写操作自动执行；敏感操作仍要求 `confirm`。 | 已验证、可恢复的重复任务。 |
| `full-access` | 所有写操作都自动执行，包括支付、删除和凭证操作。 | 仅限隔离测试账号与可恢复数据。 |

放宽权限本身需要确认，收紧权限会立即生效。即使自动批准，写操作仍会经过 gate、留下记录并执行结果核验。

> `full-access` 会取消全部操作前询问。不要在生产账号或不可恢复的数据上使用。

Sellgent 的执行边界还有三条硬约束：

- 浏览器是唯一操作通道，不向模型开放通用 shell。
- 每次批准都是一次性的，并绑定目标身份和批准时的页面状态。
- 密钥只通过环境变量进入；不要把密码、API key、验证码或 cookie 写进对话、模板、知识文档或日志。

## 登录、会话与记忆

### 浏览器身份

Sellgent 默认把登录状态保存在 `./.sellgent/chrome-profile/`。使用可见浏览器手动登录一次，后续任务会继续使用同一个 profile。

```text
/profile                         # 查看当前 profile
/profile ./profiles/store-a      # 切换账号目录
/profile default                 # 恢复默认目录
```

同一个 profile 不要同时交给两个浏览器进程使用。切换 profile 后，关闭现有浏览器窗口再开始新任务。

### 恢复会话

每次启动默认创建新对话；Sellgent 不会静默恢复上一次上下文。输入 `/resume` 选择一段已保存会话继续。

### 记住成功任务

任务完成后，可以把它保存为可复用模板：

```text
/memory template
```

之后直接用自然语言传入新数据：

```text
/上品 SKU 1602A，成本 4.4 元，重量 31g；SKU 1602B，成本 7 元，重量 37g
```

模板只减少重复探索，不会改变当前权限级别或绕过确认。

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `/permission [level]` | 查看或调整写操作确认级别。 |
| `/profile [path]` | 查看或切换浏览器登录身份。 |
| `/resume` | 选择历史会话继续。 |
| `/memory` | 查看已保存记忆。 |
| `/memory forget <id>` | 删除指定记忆。 |
| `/memory template [session-id]` | 从当前或历史会话创建模板。 |
| `/clear` | 停止使用当前模板。 |
| `exit` / `quit` | 退出 Sellgent。 |

任务运行中按 `Ctrl+C` 会中断当前任务；空闲时连续按两次 `Ctrl+C` 会退出。

## 本地数据与隐私

Sellgent 默认把运行数据留在本机：

| 路径 | 内容 |
| --- | --- |
| `.env` | 模型凭证和运行配置。 |
| `.sellgent/chrome-profile/` | 浏览器登录状态与 cookie。 |
| `sessions/` | 会话记录和终端输入历史。 |
| `logs/operations.jsonl` | 浏览器操作、批准方式和验证结果。 |
| `memory/` | 跨会话记忆、模板、知识文档和本地索引。 |

这些路径默认被 Git 忽略，但内容不会自动脱敏。共享日志或会话文件前，请自行检查其中是否含有业务数据或个人信息。

## 给开发者

Sellgent 由四层组成：

| 层 | 职责 |
| --- | --- |
| Channel | 只执行浏览器命令，不接受 shell 字符串。 |
| Perception | 把页面逐层整理成模型可读取的事实。 |
| Gate | 解析写操作、展示确认、签发一次性批准。 |
| Kernel | 驱动任务循环、核验结果并归因失败。 |

修改后至少运行：

```bash
npm run typecheck
npm run samples
```

Windows x64、Node.js 22+ 环境可额外构建单文件可执行程序：

```powershell
npm run build:exe
```

产物为 `dist/sellgent.exe`；运行机器仍需安装 `agent-browser`，并把 `.env` 放在 exe 同目录。

## 项目边界

- 当前只有 CLI，没有桌面或网页 UI。
- 不提供固定步骤的工作流 DSL，也不要求用户先编写 skill。
- 核心不包含电商平台业务逻辑；电商只是第一个使用场景。
- LLM HTTP transport、浏览器底层驱动和终端行编辑优先复用现有实现。

产品定位与取舍见 [PRODUCT.md](PRODUCT.md)，安全不变量见 [doc/INVARIANTS.md](doc/INVARIANTS.md)。遇到问题可以提交 [GitHub Issue](https://github.com/smallcjy/sellgent/issues)。

## License

本仓库当前未声明公开许可。查看、分发或复用代码前，请先与维护者确认授权范围。
