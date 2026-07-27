# Sellgent

Sellgent 是一个**对话优先（conversation-first）**的受治理网页工作 Agent。你通过自然语言描述目标；模型负责理解当前页面和规划语义动作，确定性代码负责定位元素、执行浏览器操作、验证外部结果并记录审计轨迹。

它并不把“有一个值的决定”直接当成“可以写入页面的授权”。在启用 Task Workspace 后，Sellgent 会将来源材料、提议、价值决策、目标复核、写入确认、外部验证与审计记录保持为独立环节：

```text
source → fact / proposal → value decision → action gate
       → deterministic execution → external verification → audit
```

当前 README 描述的是仓库 `main` 分支中的 CLI 行为。它适用于从源码运行的本地使用场景。

## 能做什么

- 通过对话完成受控的网页浏览、表单填写和页面操作。
- 按需启动并管理可见的 Chrome 会话，而不是依赖用户另行启动浏览器自动化服务。
- 维护可恢复的对话会话，并支持显式创建、查看和切换会话。
- 通过对话创建、审核、保存、列出和执行可复用的 Skills。
- 可选启用 Task Workspace：将任务材料转成语义化 Input Plan，并以版本化的 Value Decision 管理来源、提议和用户决策。
- 对状态变更操作执行独立的目标复核与写入确认，并通过外部证据区分成功、失败、未知和需要恢复的结果。

## 安全模型

Sellgent 的关键约束如下：

1. **模型规划，不直接执行。** 模型只能选择高层语义动作；元素定位、浏览器调用、验证和失败处理由确定性代码完成。模型可见的工具参数不包含原始 CSS selector 或浏览器命令。
2. **写入操作默认 fail-closed。** 页面状态变更必须经过共享 Gate。风险或授权状态不明确时，Sellgent 选择更严格的结果。
3. **四类决定彼此独立。** Value Decision、目标复核、写入授权，以及尚未实现的持久化决定不是同一个决定。已有的 Workspace 决策不会跳过目标复核或写入确认。
4. **来源变化会使决策过期。** 新材料不会静默覆盖既有决策；受影响的决策和授权需要显式重新处理。
5. **结果必须有外部证据。** 模型声称完成不等于完成。无法证明写入是否生效时，结果会保持为 `unknown`，不会自动重试。
6. **Skill 是目标和约束，不是脚本。** Skill 不应携带固定执行步骤、状态机、selector 或秘密信息；其中的写入仍走同一条 Gate。

> 浏览器、登录状态和网页本身都可能在操作期间发生变化。Sellgent 可能暂停并要求人工复核，或安全地停止操作，而不是猜测外部状态。

## 前置条件

### 从源码运行

准备以下环境：

- 与本项目依赖兼容的 Node.js 与 npm。
- Git（用于取得本项目及其 submodule）。
- 可在本机启动的 Chrome；自动发现失败时可通过 `CHROME_PATH` 指定可执行文件。
- 一个兼容 OpenAI Chat Completions 接口的 LLM 服务，以及对应的 API key、Base URL 和模型名。
- 当 vendored browser fork 尚未构建时，需要 Rust/Cargo 构建它。

> 本仓库尚未在 `package.json` 中声明统一的 Node.js 最低版本。构建 Windows 可执行文件的脚本要求 Node.js 22+；从源码运行请使用项目依赖可正常安装和运行的受支持 Node.js 版本。

### 不需要的旧式步骤

Sellgent 使用仓库内固定版本的 browser fork，并自行管理 Chrome。**不需要**全局安装 `@automatalabs/agent-browser`，也**不需要**在另一个终端运行 `npx agent-browser`。

## 安装与配置

### 1. 获取源码并初始化 browser fork

```bash
git clone <repository-url>
cd sellgent
git submodule update --init --recursive
npm ci
```

`vendor/agent-browser` 是项目使用的 browser fork。源码检出环境中若没有已构建的原生二进制文件，执行：

```bash
npm run build:agent-browser-fork
npm run check:agent-browser-fork
```

- `build:agent-browser-fork` 使用 Cargo 构建 fork，并写入对应的构建元数据。
- `check:agent-browser-fork` 检查 submodule、二进制文件、提交版本和构建元数据是否一致。

若你的发行包已经提供了匹配的原生二进制文件，则按发行包说明操作。当前仓库不保证 `build:exe` 产生的单个可执行文件会自动包含该原生 browser fork。

### 2. 创建 `.env`

复制 `.env.example` 为 `.env`，并至少填写以下必填项：

```env
LLM_API_KEY=your-api-key
LLM_BASE_URL=https://your-provider.example/v1
LLM_MODEL=your-model
```

这三个变量缺失任意一个时，CLI 会拒绝启动。

如需启用受治理的 Task Workspace，再加入：

```env
WORKSPACE_ENABLED=true
```

`WORKSPACE_ENABLED` 默认是 `false`。关闭或尚未选择 Workspace 时，Sellgent 仍可使用普通的对话和 Skill 路径，但不会启用 Workspace 的来源/决策治理。

### 常用可选配置

| 变量 | 用途 |
| --- | --- |
| `CHROME_PATH` | Chrome 自动发现失败时，指定 Chrome 可执行文件路径。 |
| `CHROME_STARTUP_TIMEOUT_MS` | 等待 Chrome 就绪的超时毫秒数。 |
| `CHROME_CLEANUP_TIMEOUT_MS` | 关闭受管 Chrome 的超时毫秒数。 |
| `BROWSER_COMMAND_TIMEOUT` | 浏览器命令的超时毫秒数。 |
| `SESSION_FILE` | 会话持久化文件路径；默认 `sessions/last.jsonl`。 |
| `INPUT_HISTORY_FILE` | 本地输入历史路径；默认 `sessions/.input_history`。 |
| `LOG_FILE` | 操作日志路径；默认 `logs/operations.jsonl`。 |
| `TRACE_ENABLED` | 设为 `true` 时启用 trace 诊断。 |
| `DEBUG_ENABLED` | 设为 `true` 时启用 debug 诊断输出。 |

API key、token 和其他秘密只应通过环境变量提供；不要把它们写入 Skill、源码、日志或对话输入中。

## 启动 Sellgent

```bash
npm start
```

启动后，CLI 会载入配置并恢复或创建一个对话会话。若已有一个会话，会询问是否继续；存在多个会话时，会显示可选列表。受管浏览器会在需要网页能力时由 Sellgent 处理，并在退出时清理。

普通任务直接使用自然语言输入。例如：

```text
打开账户设置页面，告诉我有哪些可以编辑的字段。
```

```text
填写 display name，但在提交前先让我确认。
```

涉及页面状态变更时，先确认高亮/复核的目标，再确认实际写入。确认目标并不等于授权写入；拒绝写入确认时，页面不应被该操作修改。

### 退出和中断

- 输入 `exit` 或 `quit` 退出 CLI。
- 执行命令期间按 Ctrl+C 会中断当前命令并安全停止。
- 空闲时连续按两次 Ctrl+C 退出 CLI。

## 会话与恢复命令

以下命令由 CLI 确定性处理，不经过模型：

| 命令 | 说明 |
| --- | --- |
| `sessions` | 列出持久化的会话。 |
| `sessions new [name]` | 创建并切换到一个新会话；`name` 可选。 |
| `sessions load <id>` | 加载并切换到指定 ID 的会话。 |
| `undo` / `undo last` | 请求撤销最近可撤销的操作。 |
| `undo session` | 请求撤销当前会话中可撤销的操作。 |

撤销能力受实际外部操作限制；不可逆或无法安全恢复的操作可能被拒绝。

## 使用 Task Workspace（可选）

Task Workspace 是任务范围内的受治理协作面，而不是任意文件系统或长期记忆目录。它将用户材料映射为来源，并保留事实、提议、Value Decision、修订与过期状态之间的区别。

### 1. 启用并选择 Workspace

先在 `.env` 中设置：

```env
WORKSPACE_ENABLED=true
```

启动 Sellgent 后，使用一个已有的 Workspace 根目录和两个**不同且可读**的材料目录：

```text
workspace use <root> fact_material=<path> user_rule_material=<path>
```

示例：

```text
workspace use C:\work\campaign fact_material=C:\work\campaign\facts user_rule_material=C:\work\campaign\rules
```

执行此命令只会选择 Workspace 与材料角色映射，不会立即读取其中的文件。`fact_material` 与 `user_rule_material` 必须是不同的目录。

### 2. 刷新来源并查看 Input Plan

```text
workspace refresh
workspace status
```

- `workspace refresh` 会重新盘点映射的来源，并在盘点成功后尝试生成或刷新 Input Plan。
- `workspace status` 显示 Workspace 状态、当前来源状态和已生成的 Input Plan。
- `workspace plan` 可显式请求生成/刷新语义 Input Plan。

Input Plan 会显示语义输入 ID、用途、解析类型、来源数量、责任方、修订号、状态、敏感性和异常信息。它不应在普通输出中泄露受控来源的内容。

### 3. 记录 Value Decision

Input Plan 中展示的修订号是乐观并发控制的一部分。使用当前显示的 ID 和 revision：

```text
workspace decide <semanticInputId> <expectedRevision> <answer>
```

示例：

```text
workspace decide target-market 0 approved-value
```

如果材料或决策已变化，旧 revision 会冲突。请先执行 `workspace status` 或 `workspace refresh`，查看最新状态后再重新决策。

### 4. 编辑并接受提议

模型或其他过程生成的提议不自动成为用户决定。编辑提议：

```text
workspace proposal edit <semanticInputId> <expectedProposalRevision> <content>
```

接受某一精确版本的提议：

```text
workspace proposal accept <semanticInputId> <exactProposalRevision> <expectedDecisionRevision>
```

例如：

```text
workspace proposal edit product-copy 1 revised copy
workspace proposal accept product-copy 2 0
```

编辑提议只会产生新提议版本；必须显式接受精确版本，才会记录对应的 Value Decision。

### Workspace 生命周期命令

| 命令 | 说明 |
| --- | --- |
| `workspace status` | 查看 Workspace、来源和 Input Plan 状态。 |
| `workspace refresh` | 重新盘点来源，并尝试刷新 Input Plan。 |
| `workspace plan` | 显式生成或刷新 Input Plan。 |
| `workspace decide <semanticInputId> <expectedRevision> <answer>` | 以当前 revision 提交一个 Value Decision。 |
| `workspace proposal edit <semanticInputId> <expectedProposalRevision> <content>` | 编辑指定语义输入的提议。 |
| `workspace proposal accept <semanticInputId> <exactProposalRevision> <expectedDecisionRevision>` | 接受精确提议版本并记录 Value Decision。 |
| `workspace fallback` | 仅在 CLI 明确允许时，显式选择安全的旧路径回退。 |
| `workspace close` | 关闭当前任务的 Workspace；未解决或待处理的受治理状态会被明确标记为已放弃，且不会自动进入 fallback。 |

### Workspace 与浏览器操作的关系

- 已决定的值不是浏览器写入授权。
- 每次受治理写入前，来源和决策可能需要重新验证；来源变化会使依赖它们的决策过期。
- 即使 Workspace 决策仍有效，页面目标复核与写入确认仍是独立的必经步骤。
- 受治理执行被阻止时，先检查 `workspace status`、刷新材料并处理未解决输入。只有 CLI 明确允许时才使用 `workspace fallback`。
- `unknown` 写入结果不会自动重试。请重新观察外部页面，并按需要开始新的安全处理周期。

## Skills：通过对话创建和使用

Skill 是可复用的目标、约束和领域知识载体，不是固定步骤脚本。普通用户流程是通过对话完成：

```text
帮我创建一个可复用的 Skill，用于在这个页面填写并提交表单。
```

Sellgent 会在需要时请求澄清、展示候选定义、要求审核，并将“验证候选内容”和“保存 Skill”作为独立动作处理。保存后的 Skill 可以在对话中请求列出或执行：

```text
有哪些可用的 Skills？
```

```text
运行 test-form Skill。
```

Skill 只有经过验证并记录到 verified index 后才可被发现和加载。仅仅把任意 YAML 文件放到 `skills/` 目录中**不会**使它自动可列出或执行；这避免未经审核的本地文件仅因出现在磁盘上就获得可执行能力。

对于实现者，Skill 结构和限制由 `src/skill/schema.ts` 定义：不要在 Skill 中加入固定 workflow、状态机、可执行脚本、原始 selector 或秘密信息。

## 本地运行文件与隐私

默认情况下，运行时可能创建以下本地文件：

| 路径 | 内容 |
| --- | --- |
| `sessions/last.jsonl` | 对话会话持久化数据。 |
| `sessions/.input_history` | 用户在 CLI 输入的原始指令历史，用于本地输入回调。 |
| `logs/operations.jsonl` | 操作日志。 |
| `skills/.verified-index.json` | 已验证、可发现的 Skill 索引。 |

这些文件均应视为本地运行数据。特别是输入历史会保存原始输入文本；不要在 CLI 中输入不应保留的秘密信息。敏感运行值会尽可能限制在必要的短暂执行路径中，不应出现在普通 CLI、日志或 trace 输出中。

## 开发、构建与验证

常规检查：

```bash
npm run typecheck
npm test
npm run check:agent-browser-fork
npm run test:agent-browser-fork
```

浏览器 smoke test 依赖本地可用的 Chrome 与匹配的 browser fork，默认会跳过。显式启用：

```bash
CHROME_SMOKE=1 npm run test:smoke
```

Windows PowerShell：

```powershell
$env:CHROME_SMOKE = '1'
npm run test:smoke
```

构建 Windows SEA 可执行文件：

```bash
npm run build:exe
```

该构建脚本需要 Node.js 22+。原生 browser fork 的分发和定位仍需按相应发行包说明处理，不应假设单个 `sellgent.exe` 已包含所有原生运行依赖。

## 故障排查

### 提示缺少 LLM 配置

确认 `.env` 同时包含并填写了：

```env
LLM_API_KEY=...
LLM_BASE_URL=...
LLM_MODEL=...
```

### browser fork 未找到、未构建或校验不一致

在仓库根目录执行：

```bash
git submodule update --init --recursive
npm run build:agent-browser-fork
npm run check:agent-browser-fork
```

构建需要可用的 Cargo/Rust 工具链。

### Chrome 无法启动

安装可用的 Chrome，或在 `.env` 中提供可执行文件路径：

```env
CHROME_PATH=C:\Program Files\Google\Chrome\Application\chrome.exe
```

### 受治理执行被阻止

使用：

```text
workspace status
workspace refresh
```

检查来源、Input Plan 与决策是否仍然有效，并处理显示的未解决或过期输入。不要把 `workspace fallback` 当作绕过机制；只有 CLI 表明允许时才可选择它。

### 找不到某个 Skill

通过对话要求 Sellgent 创建/保存或列出 Skill。检查该 Skill 是否已进入 verified index；任意未索引的 YAML 文件都不会被自动发现。

### 浏览器操作安全停止

不要假设页面已经或没有被修改。重新观察页面和外部结果，完成需要的目标复核、确认或人工恢复步骤。对于 `unknown` 结果，Sellgent 不会自动重试写入。

## 当前限制

- Task Workspace 的丰富治理图、审计关联和恢复上下文以当前进程/任务为范围；尚不提供崩溃后或跨会话的治理状态恢复。
- 不提供浏览器状态恢复、实时 Workspace 文件监控、多用户审批/RBAC、远程接管或 dashboard。
- 登录、CAPTCHA、一次性验证码和过期会话等状态需要人工处理。
- 不支持任意脚本执行；Skill 也不是可执行 workflow 格式。
- Workspace 必须显式启用并选择，普通对话路径不会自动变为受治理任务。
- 无法验证外部写入是否生效时，结果会保守地保持为 `unknown` 或 `recovery_required`，而不是自动重试。

## 深入文档

- [产品架构与不变量](CLAUDE.md)
- [v0.9.0 需求规格（设计背景）](doc/specs/version_specs/v0.9.0.md)
- [v0.9.0 实现计划（设计背景）](doc/arch&plan/v0.9.0_implementation_plan.md)
- [Deferred-feature ledger](doc/specs/deferred_features.md)
- [Build-vs-reuse boundary](doc/specs/notes/build_vs_reuse_boundary.md)

## 贡献与许可

这是一个持续演进中的研究/原型项目。欢迎围绕明确的需求规格和实现计划提出改进。

本仓库当前未声明公开许可；在分发或复用前，请先与项目维护者确认许可条件。
