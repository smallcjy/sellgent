# Sellgent

**用一句话交代任务，让 agent 在真实浏览器里替你完成。**

Sellgent 面向不写代码、但需要操作网站后台的人。它会自己观察页面、寻找入口并完成多步操作；在默认权限下，任何会改变页面的动作都会先展示确认卡片，执行后再读取页面确认结果。

当前版本是从源码运行的本地 CLI，适合处理商品维护、后台录入、资料查询、批量表单等浏览器任务。

## 你可以怎么用

直接描述目标，不需要写脚本或配置工作流：

```text
打开商品管理页，找到“无线鼠标 X200”，告诉我当前价格和库存，不要修改。
```

```text
把“无线鼠标 X200”的价格从 99 改成 89，保存后重新读取页面确认结果。
```

```text
进入订单 20260812001，整理收件信息和商品明细；不要发货。
```

Sellgent 会把浏览、定位和操作串起来。读取页面不需要确认；点击、填写、选择、上传、提交等写操作是否询问，取决于当前权限级别。

## 构建与运行

### 1. 准备环境

需要：

- Node.js，建议使用当前 LTS；构建 Windows 可执行文件需要 Node.js 22 或更高版本。
- 本机 Chrome，或由 `agent-browser` 安装的专用浏览器。
- 一个兼容 OpenAI Chat Completions 接口的模型服务，以及 API key、base URL 和模型名。

先安装浏览器驱动：

```bash
npm install -g agent-browser
```

如果本机没有可用的 Chrome：

```bash
agent-browser install
```

### 2. 获取并安装 Sellgent

```bash
git clone https://github.com/smallcjy/sellgent.git
cd sellgent
npm ci
```

当前版本直接调用全局安装的 `agent-browser`，不需要 submodule，也不需要单独编译浏览器组件。

### 3. 配置模型

复制示例配置：

```bash
cp .env.example .env
```

Windows PowerShell：

```powershell
Copy-Item .env.example .env
```

至少填写三项：

```env
LLM_API_KEY=your-api-key
LLM_BASE_URL=https://your-provider.example/v1
LLM_MODEL=your-model
```

建议第一次使用时同时开启可见浏览器，并保持最严格的确认级别：

```env
BROWSER_HEADED=true
PERMISSION_LEVEL=default
```

完整的可选配置和注释见 [`.env.example`](.env.example)。除上面的模型配置外，其他服务都不是完成基础浏览器任务的前提。

### 4. 启动

```bash
npm start
```

看到 `Say it. It clicks.` 和输入框后即可输入任务。Sellgent 只在任务需要时启动浏览器；退出 CLI 时会关闭本次受管的浏览器会话。

### 5. 构建 Windows 可执行文件（可选）

在 Windows x64、Node.js 22+ 环境执行：

```bash
npm run build:exe
```

产物位于 `dist/sellgent.exe`。将 `.env` 放在 exe 同目录；运行机器仍需安装 `agent-browser`，并准备 Chrome 或执行 `agent-browser install`。日常从源码使用时不需要执行这一步。

## 第一次使用

### 第一步：登录目标网站

确保 `.env` 中有：

```env
BROWSER_HEADED=true
```

启动 Sellgent，然后输入：

```text
打开 https://example.com/login，我要手动登录。页面打开后等我。
```

在弹出的 Chrome 窗口中自行输入账号、密码和验证码。不要把密码、API key、验证码或 cookie 发到 Sellgent 的对话框里。

登录状态默认保存在 `.sellgent/chrome-profile/`，以后启动会继续使用。该 profile 与日常 Chrome 隔离，不会复用日常浏览器的 cookie 和历史记录。

### 第二步：先跑一个只读任务

第一次连接某个站点时，先确认页面能正常打开和读取：

```text
打开商品管理页，告诉我页面标题、当前账号名称和前三个商品；只查看，不要修改。
```

如果站点跳回登录页，重新手动登录；如果浏览器没有显示，检查 `BROWSER_HEADED=true` 后重启。

### 第三步：完成一次写操作

把目标、改动和完成标准放在同一句话里：

```text
找到商品“无线鼠标 X200”，把售价改为 89 元并保存；保存后重新读取售价，确认页面显示 89 元。
```

在默认权限下，Sellgent 会先展示确认卡片。核对目标和新旧值后再批准；页面读回目标值，任务才算完成。

## 如何把任务说清楚

一条好指令通常包含四件事：

1. **从哪里开始**：网站地址、页面名称，或当前已经打开的页面。
2. **操作哪个对象**：商品名、订单号、客户名等人能识别的标识。
3. **想得到什么结果**：要读取的字段，或要改成的准确值。
4. **什么不能做**：不要提交、不要付款、只保存草稿、遇到多个同名项先问等。

例如：

```text
在商品后台找到 SKU A-1042，把库存改为 30，只保存草稿，不要发布；如果有多个 A-1042，先列出来让我选。
```

不必告诉 Sellgent selector、XPath 或点击顺序。网页结构发生变化时，让它重新观察页面通常比指定坐标或技术路径更可靠。

## 确认、纠正和失败处理

### 普通确认

普通写操作会显示目标、动作和新旧值。输入 `y` 批准，输入 `n` 拒绝。

如果目标或值不对，直接在确认卡片下用一句话纠正：

```text
不是 Pro 版，是列表里的标准版。
```

这会拒绝当前动作，并让 Sellgent 带着纠正重新观察页面。纠正可能被记住，用于以后同站点、同账号下的类似任务。

### 强确认

支付、删除、输入凭证或验证码等敏感动作会要求输入完整的 `confirm`。其他输入都不会批准该动作。看到强确认时，请再次核对账号、对象、金额和不可逆后果。

### 页面结果不符合批准内容

如果 Sellgent 报告页面没有变、目标已失效，或页面变成了未批准的状态，不要立刻重试写操作。先让它重新读取当前页面：

```text
先不要继续修改。重新读取当前页面，告诉我目标字段现在的值和可见状态。
```

任务步数超过上限时，缩小范围，例如把“处理全部商品”拆成“先处理前 5 个并汇报”。

## 权限级别

查看当前级别：

```text
/permission
```

切换级别：

```text
/permission default
/permission accept-writes
/permission full-access
```

| 级别 | 行为 | 建议用途 |
| --- | --- | --- |
| `default` | 每个写操作都询问；敏感操作要求 `confirm`。 | 首次使用、真实账号、重要数据。 |
| `accept-writes` | 普通写操作自动执行；支付、删除、凭证仍要求 `confirm`。 | 已验证过的重复任务。 |
| `full-access` | 所有写操作都自动执行，包括支付、删除和凭证操作。 | 仅限隔离的测试账号与可恢复数据。 |

从严格级别切到更宽松级别时，CLI 会再确认一次；切回更严格级别不需要确认。权限设置会写回 `.env`，下次启动继续生效。

> `full-access` 不是“少问几次”，而是取消全部操作前确认。不要在真实生产账号上开启。

## 登录身份与 Profile

查看当前 Chrome profile：

```text
/profile
```

切换到另一个 profile：

```text
/profile ./profiles/store-a
```

恢复内置默认路径：

```text
/profile default
```

一个 profile 对应一套独立登录状态，也作为记忆的账号边界。管理多个店铺或账号时，建议每个账号使用单独目录。切换后设置会写入 `.env`；若浏览器已经打开，先结束当前任务并重新启动 Sellgent。

同一个 profile 不要同时被两个浏览器进程占用，否则 Chrome 可能因目录锁无法启动。

## 会话、记忆和模板

### 恢复历史会话

每次启动默认创建一段新对话，不会静默恢复上次内容。输入：

```text
/resume
```

选择一段已保存会话继续。方向键历史只用于找回自己输入过的指令，不等于恢复模型和浏览器上下文。

### 查看和删除记忆

```text
/memory
/memory forget <id>
```

Sellgent 会从纠正和成功任务中积累站点知识、账号偏好和经过页面地标校验的操作路线。路线失效时会放弃旧路线并重新探索；记忆不会替代写操作的权限规则。

### 把一段任务保存为模板

完成一次值得复用的多步骤任务后：

```text
/memory template
```

也可以从历史会话创建：

```text
/memory sessions
/memory template <session-id>
```

保存后，把数据直接写在模板名后面；不需要 JSON：

```text
/上品 SKU 1602A，成本 4.4 元，重量 31g；SKU 1602B，成本 7 元，重量 37g
```

模板会在后续对话中保持生效，输入 `/clear` 停止使用。模板缩短导航和字段解释，但不会改变当前权限级别。

### 添加业务知识

把定价规则、类目约定等判断依据写到 `memory/knowledge/<名称>.md`：

```markdown
---
source: 内部商品运营规范 2026-08
---

# 定价规则

售价不得低于到手成本的 1.15 倍。
```

`source` 必须填写。Sellgent 会按任务需要检索这些文档；文档用于帮助判断，不会自行触发操作，也不会绕过确认。

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `/permission [level]` | 查看或调整写操作确认级别。 |
| `/profile [path]` | 查看或切换浏览器登录身份。 |
| `/resume` | 选择一段历史会话继续。 |
| `/memory` | 查看已保存记忆。 |
| `/memory forget <id>` | 删除指定记忆。 |
| `/memory sessions` | 列出可用于创建模板的历史会话。 |
| `/memory template [session-id]` | 从当前或历史会话创建任务模板。 |
| `/<模板名> <自然语言数据>` | 使用一个已保存模板。 |
| `/clear` | 停止使用当前模板。 |
| `exit` / `quit` | 退出 Sellgent。 |

任务运行中按 `Ctrl+C` 会中断当前任务；空闲时连续按两次 `Ctrl+C` 会退出。

## 本地数据与隐私

| 路径 | 保存内容 |
| --- | --- |
| `.sellgent/chrome-profile/` | 登录 cookie 和网站本地状态。 |
| `sessions/last.jsonl` | 会话历史。 |
| `sessions/.input_history` | 你在 CLI 中输入过的原文。 |
| `logs/operations.jsonl` | 浏览器操作、批准方式和验证结果。 |
| `memory/memory.sqlite` | 跨会话记忆与知识索引。 |
| `memory/templates/` | 可读、可编辑的任务模板。 |
| `memory/knowledge/` | 你提供的业务知识文档。 |

这些默认路径已被 Git 忽略，但内容没有自动脱敏。不要在对话、模板或知识文档中输入密码、API key、验证码、cookie 等秘密；外部服务的密钥只放在 `.env`。

## 常见问题

**启动时报缺少 LLM 配置**

检查 `.env` 是否位于当前运行目录（Windows exe 则在 exe 同目录），并填写 `LLM_API_KEY`、`LLM_BASE_URL`、`LLM_MODEL`。

**找不到 `agent-browser`**

执行 `npm install -g agent-browser`。如果需要固定某个可执行文件，可在 `.env` 中设置 `BROWSER_CLI_PATH`。

**Chrome 无法启动或没有弹出窗口**

确认 `BROWSER_HEADED=true`，本机有 Chrome；没有时执行 `agent-browser install`。还要检查同一个 profile 是否正被其他 Chrome 或 Sellgent 进程占用。

**每次启动都要重新登录**

输入 `/profile` 检查当前路径是否变化，并确认该目录有写权限。不要把 profile 放在会被临时清理的位置。

**写操作没有出现确认卡片**

输入 `/permission` 查看当前级别。切换到 `/permission default` 后，每个写操作都会再次询问。

**任务一直找不到目标或反复滚动**

给出更稳定的人类标识，例如完整商品名、SKU、订单号和页面名称；把大任务拆小，并先要求只读列出候选项。

**结果状态不确定**

先让 Sellgent 只读检查当前页面和目标字段，再决定是否继续。不要在未知状态下重复提交、付款或删除。

## 进一步了解

- [PRODUCT.md](PRODUCT.md)：产品定位、使用边界和安全原则。
- [doc/INVARIANTS.md](doc/INVARIANTS.md)：确认、执行和审计必须遵守的不变量。
- [`.env.example`](.env.example)：全部运行配置与注释。

Sellgent 仍处于持续演进阶段。本仓库当前未声明公开许可；分发或复用前请先与维护者确认。
