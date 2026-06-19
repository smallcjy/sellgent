# 架构借鉴：Claude Code 的自研 / 复用边界实践（源码版）

> 初次调研：2026-06-17（基于编译后的单体二进制，多处只能推测）
> **本次重写：2026-06-18（基于 source-map 还原的完整源码，逐条核实）**
> 性质：对 `build_vs_reuse_boundary.md` §4 业内横向对照的一次**源码级**实证补强。

## 调研对象

- 参考项目：Claude Code v2.1.88（Anthropic 官方 CLI agent），由 `cli.js.map` 的 `sourcesContent` 无损还原，共 4756 个源文件、核心源码（`src/` + `vendor/`）1906 个文件。
- 本机路径：`C:\D盘\Project\agents\claude-code\`（`src/` 即还原后的 TS/TSX 源码）。
- 为什么选它：本项目要做的就是"薄 harness + 管控自研、接入复用"的 agent 内核。Claude Code 是这一路线最纯粹、最被克制的工业级样本。**上一版只能看二进制、靠字符串签名间接佐证；这一版能读到每个文件，因此把"推测"升级为"可点开核对的代码事实"，并修正了上一版的一处实质性错误（见 §0）。**

---

## 0. 对上一版（二进制版）的修正

| 上一版结论（基于二进制推测） | 源码核实后的真相 | 影响 |
|---|---|---|
| "LLM 接入是**单 provider**、直贴官方 `@anthropic-ai/sdk`，连 provider 抽象层都没有，比 OpenHands 更薄。" | **错。** 存在一个**自研的 provider-switch 层**（`src/services/api/client.ts`），按环境变量在**四个官方 Anthropic SDK 变体**间分派：first-party / Bedrock / Vertex / Foundry(Azure)。`package.json` 同时声明 `@anthropic-ai/sdk`、`@anthropic-ai/bedrock-sdk`、`@anthropic-ai/vertex-sdk`、`@anthropic-ai/foundry-sdk`，外加完整的 AWS/Azure/Google 认证栈。 | **重要**。校准了 §3.1 的判读：claude-code 不是"无抽象层"，而是"**有抽象层，但只跨同一家厂商的多部署通道，不跨厂商**"。详见 §2.1。 |
| "`零声明依赖`：`dependencies: {}`，全部打进二进制。" | 那是**发行产物**的形态。开发期 `package.json` 有 ~90 个声明依赖（见 §3）。 | 次要，措辞修正。 |
| "工具表自研、强 schema" — 当时靠 `sdk-tools.d.ts` 间接推断。 | **证实且更强**：`src/Tool.ts`（792 行）是手写的工具接口，自带 `checkPermissions`/`isDestructive`/`isReadOnly`/`toAutoClassifierInput` 等管控钩子，且 `buildTool` 的默认值**fail-closed**（默认 `isReadOnly:false`、`isConcurrencySafe:false`）。见 §2.3。 | 增强，结论不变。 |
| "循环自研" — 当时"无法从代码层面验证"。 | **证实**：`src/query.ts` 是手写的 async generator 状态机（`while(true)`），零编排框架。见 §2.2。 | 从"间接佐证"升级为"直接证据"。 |

---

## 1. 全景：它复用了什么、自研了什么（源码分类表）

逐项给出 file 锚点与 REUSE / SELF-BUILT / HYBRID 判定。

| 组件 | 判定 | 锚点与证据 |
|---|---|---|
| **Agent 循环**（turn 引擎、流式、工具分派） | **SELF-BUILT** | `src/query.ts` `query()` async generator + `queryLoop()` 的 `while(true)`；只 import `@anthropic-ai/sdk` 的类型，无 langchain/langgraph/ai-sdk。 |
| **工具协议层**（Tool 接口 + 注册） | **SELF-BUILT** | `src/Tool.ts:362`（Tool 接口）、`src/tools.ts:193`（`getAllBaseTools` 注册表）。 |
| **权限 / 安全管控** | **SELF-BUILT** | `src/utils/permissions/permissions.ts`（规则引擎 allow/deny/ask + 模式系统）；无 Casbin/OPA 之类外部库。 |
| **自动模式安全分类器** | **SELF-BUILT（且是一次 LLM 调用）** | `src/utils/permissions/yoloClassifier.ts:1027` 用 `getClassifierModel()` 调 Claude 判断命令是否危险。 |
| **Hook 系统**（PreToolUse/PostToolUse） | **SELF-BUILT** | `src/utils/hooks.ts`（生成子进程、超时、聚合结果，全手写）。 |
| **LLM 接入：provider-switch** | **SELF-BUILT 薄层** | `src/services/api/client.ts:88` `getAnthropicClient()` 按 env 分派；`src/utils/model/providers.ts:4` `type APIProvider = 'firstParty'\|'bedrock'\|'vertex'\|'foundry'`。 |
| **LLM SDK 本体** | **REUSE** | 四个官方 `@anthropic-ai/*-sdk`（见 `package.json`）。都返回同一 Claude 协议（代码里 `as unknown as Anthropic`）。 |
| **MCP 接入**（外部工具/资源） | **REUSE + 自研连接管理** | `src/services/mcp/client.ts` 直接 import `@modelcontextprotocol/sdk` 的 Client/各 transport，外面包一层自研 `MCPConnectionManager`。 |
| **终端 UI 渲染引擎（Ink）** | **SELF-BUILT（重写，非包装）** | `src/ink/`（96 文件）含自研 `reconciler.ts`/`renderer.ts`/焦点管理，直接 import `react-reconciler`；`package.json` 里的 `ink@6.8.0` 形同未用的残留。 |
| **Bash/shell 执行** | **REUSE** | `src/utils/Shell.ts` 用 Node `child_process.spawn`；部分 auth/git 用 `execa`。 |
| **检索（Grep/Glob）** | **HYBRID** | `src/utils/ripgrep.ts` 调系统 `rg` 或内嵌 ripgrep；Glob 也走 ripgrep。 |
| **Skills 加载器** | **SELF-BUILT** | `src/skills/loadSkillsDir.ts` 自研：解析 markdown frontmatter，遍历 user/project/bundled/MCP 来源。 |
| **Plugins 系统** | **SELF-BUILT** | `src/plugins/builtinPlugins.ts` 自研注册表（plugin 可提供 skills/hooks/MCP server）。 |
| **可观测性（Telemetry）** | **REUSE 标准 + 自研 exporter** | 全套 `@opentelemetry/*`；自研 `firstPartyEventLogger.ts` / `bigqueryExporter.ts` 接在 OTel 接口上，懒加载省启动成本。 |
| **原生模块**（音频/按键/URL/图像） | **SELF-BUILT NAPI** | `vendor/{audio-capture,modifiers-napi,url-handler,image-processor}-src`，TS 包装 + 预编译 `.node`，平台 fallback。 |
| **CLI 框架 / HTTP / schema / diff** | **REUSE** | `commander`、`undici`、`zod`、`diff` 等成熟轮子。 |

**一句话**：循环、工具协议、权限/安全、扩展加载器（skills/plugins）、UI 引擎、provider-switch —— **自研**；LLM SDK、MCP SDK、shell、检索、遥测标准、CLI/HTTP —— **复用**。精确落在 `build_vs_reuse_boundary.md` 的四条判据上。

---

## 2. 三个关键接缝的源码细节

### 2.1 LLM 接入：自研薄 provider-switch（修正后的核心发现）

`src/services/api/client.ts` 的 `getAnthropicClient()`（第 88 行起）按环境变量依次分派：

- `CLAUDE_CODE_USE_BEDROCK` → `new AnthropicBedrock(...)`（含 AWS 凭据刷新 / Bearer token / `AWS_REGION` 逻辑，client.ts:153）
- `CLAUDE_CODE_USE_FOUNDRY` → `new AnthropicFoundry(...)`（Azure AD `DefaultAzureCredential` 或 API key，client.ts:191）
- `CLAUDE_CODE_USE_VERTEX` → `new AnthropicVertex(...)`（GoogleAuth + 按模型选 region，client.ts:221）
- 默认 → `new Anthropic(...)`（first-party，支持 OAuth 订阅 token 或 API key，client.ts:301）

四个分支**都返回 `Anthropic` 类型**（`as unknown as Anthropic`）——因为它们说的是**同一套 Claude 消息协议**，只是部署通道不同（直连 / AWS / GCP / Azure）。`src/utils/model/providers.ts:4` 把这四个收敛成一个枚举 `APIProvider`。

**这与 litellm 的本质区别**：litellm 是**跨厂商**中间层（把 OpenAI/Anthropic/Gemini 抹平成一套调用）。claude-code 的 switch 是**同厂商、跨云**——永远是 Claude，只换它跑在谁家基础设施上。所以它依然没有"多厂商抽象税"，但确实有一层薄薄的"多部署通道"自研适配，**不是上一版说的"连抽象层都没有"**。

> 对 §3.1 判读的校准：判据应细分为两问。①**是否跨厂商**（OpenAI vs Anthropic vs …）——claude-code 答"否"，所以不用 litellm。②**是否跨部署通道**（同一模型的直连/Bedrock/Vertex/Azure）——claude-code 答"是"（要服务企业自带云的客户），所以自研了这层薄 switch。本项目当前两问都答"否"（单厂商、单通道），故 §3.1 "v0.0.1 直贴官方 SDK、不上中间层"**依然成立**；但要知道：将来若要服务"自带云"的企业客户，参照物不是 litellm，而是 claude-code 这种**同厂商多通道 switch**。

### 2.2 Agent 循环：手写 async generator 状态机

- 入口 `query()` 是 `async function*`（`src/query.ts:219`），yield 流式事件 / 消息。
- 核心 `queryLoop()` 内 `while(true)`（query.ts:308），每轮：调模型流式 → 检测 `tool_use` 块（`needsFollowUp`，query.ts:827）→ 执行工具 → 收集 `tool_result` 追加进 messages → `continue`。
- 停止条件：`!needsFollowUp`（无更多 tool_use）即返回 `{ reason: 'completed' }`（query.ts:1354–1356），另有 prompt 过长 / 主动压缩 / 输出超限的恢复闸门。
- **工具并发**：`src/tools/.../toolOrchestration.ts` 的 `partitionToolCalls()` 把工具分成"只读可并行批"与"非只读串行"，只读批用 `runToolsConcurrently()` 并发（默认上限 10）。这正是本项目工具层将来要抄的并发安全模型。
- 子代理：`Agent` 工具像普通工具一样被分派，经 `runAgent.ts`/`forkSubagent.ts` 派生，带 `queryTracking.{chainId,depth}` 追踪链路。

**零编排框架**：`query.ts` 只 import `@anthropic-ai/sdk` 的两个类型，全程手写。

### 2.3 权限 / 安全：自研多层管控（本项目第一设计原则的最佳参照）

核心解析器 `hasPermissionsToUseToolInner`（`src/utils/permissions/permissions.ts`，~1071 行起）的判定顺序：

1. **deny 规则**命中 → 拒绝
2. **ask 规则**（工具级）命中 → 询问
3. **`tool.checkPermissions()`**（工具自定义，如 bash 子命令规则）→ 拒绝/询问/放行
4. 工具实现自身拒绝 → 拒绝
5. **内容级 ask 规则**优先于 bypass 模式
6. **安全禁区**（`.git/`、`.claude/`、shell 配置）**bypass-immune**——即使在 bypassPermissions 模式也强制询问
7. 模式判定（bypassPermissions / plan）→ 放行
8. **allow 规则**命中 → 放行
9. 剩余 "passthrough" → 转 "ask"

值得抄的设计：
- **自动模式的安全分类器是一次 LLM 调用**（`yoloClassifier.ts:1027`，用小快模型判断命令是否危险），配 ~60 个只读工具的 allowlist 走快路径跳过分类器，外加"连续 3 次 / 累计 20 次拒绝后回退为人工询问"的 denial tracking。
- **管控钩子是 Tool 接口的一等成员**：`isDestructive`/`isReadOnly`/`isConcurrencySafe`/`checkPermissions`/`toAutoClassifierInput` 都在 `Tool.ts` 上，且 `buildTool` 默认 **fail-closed**（`Tool.ts:757`：默认当作"会写、不可并发"）。
- **Hook 系统**（`utils/hooks.ts`）让用户配置的 PreToolUse/PostToolUse 在权限判定点介入，可返回 `{behavior:'allow'|'deny', updatedInput, message}`。

---

## 3. 开发期依赖清单（节选，校正"零依赖"误读）

`package.json` 实际声明 ~90 个 runtime 依赖。代表性的：

- LLM：`@anthropic-ai/sdk` `@anthropic-ai/bedrock-sdk` `@anthropic-ai/vertex-sdk` `@anthropic-ai/foundry-sdk`
- 云认证：`@aws-sdk/*`（bedrock/sts/credential-provider）、`@azure/identity`、`google-auth-library`
- 协议/MCP：`@modelcontextprotocol/sdk`
- 遥测：~20 个 `@opentelemetry/*`
- UI：`react` `react-reconciler` `ink`（残留）`chalk` `cli-boxes` `marked` `highlight.js`
- 基础：`commander` `zod` `zod-to-json-schema` `ajv` `diff` `undici` `ws` `execa` `chokidar` `lru-cache` `picomatch` `yaml`
- 本地 stub（`file:./stubs/*`）：`@anthropic-ai/sandbox-runtime`、`@ant/claude-for-chrome-mcp`、`color-diff-napi` 等——monorepo 内部包，非外部 npm。

"零依赖"只是**编译进单体二进制后对终端用户的呈现**，不是开发期形态。

---

## 4. 与本项目的对比

| 维度 | Claude Code（源码核实） | 本项目（v0.0.1 现状） | 差异判断 |
|---|---|---|---|
| agent 循环 | 手写 async generator 状态机，零框架 | 自研薄循环（方案 A） | **一致**，路线坐实 |
| 工具并发 | 只读并行 / 非只读串行的分区模型 | （待定，看工具层成熟度） | **强可借鉴点**（见 §2.2） |
| LLM 接入 | 自研薄 provider-switch（同厂商 4 通道）+ 复用 4 个官方 SDK | 单厂商单通道，直贴官方 SDK | **当前一致**；但 claude-code 比上一版认知更"厚"一点（见 §2.1 校准） |
| 意图理解 | 模型原生 function calling，工具全 schema 化 | 委托 LLM function calling（§2.0） | **一致** |
| 管控原语 | `checkPermissions`/`isDestructive` 等是 Tool 接口一等成员 + fail-closed 默认 + LLM 分类器 | 人工确认/操作日志/停止条件（第一设计原则） | **一致**，且 claude-code 给出了远更完整的落地形态 |
| 外围适配 | shell/检索/遥测/UI 全复用或标准化 | ERP/渠道适配"复用为主" | **一致** |

---

## 5. 借鉴建议（源码版更新）

- **可直接借鉴**
  1. **把管控做成 Tool 接口的一等结构化成员，且默认 fail-closed**。照 `Tool.ts` 的形态：每个工具声明 `isReadOnly`/`isDestructive`/`isConcurrencySafe`/`checkPermissions`，构造器默认按"会写、不可并发"兜底。本项目"误操作防护"的第一设计原则可直接落成这种工具协议契约，而不是散在循环里的 if。
  2. **只读工具并行、写工具串行的分区并发模型**（§2.2）。本项目工具一旦变多，这是现成的安全并发骨架。
  3. **危险命令用一次小模型分类 + 只读 allowlist 快路径 + 拒绝累计回退人工**（§2.3）。本项目的"确认安全语义"可参照这套分层，而非一刀切全部询问。
  4. **每个工具配强类型 Input/Output schema（zod）**，与"委托 LLM 做参数生成"天然契合。

- **需改造适配 / 需重新认知**
  1. **LLM 接入的参照物要分两层看**（§2.1 校准）：本项目 v0.0.1 单厂商单通道，**直贴官方 SDK 仍是对的**；但若将来要服务"自带 AWS/Azure/GCP"的企业客户，参照的不是 litellm，而是 claude-code 这种**同厂商多部署通道的薄 switch**——按 env 选 SDK 变体，返回同一协议类型。提前知道这条演进路径，但不提前实现。
  2. MCP 接入：claude-code 直用官方 MCP SDK + 自研连接管理。本项目 ERP/渠道是否走 MCP，仍按"平台是否有 MCP server"逐个判断，不强行套。

- **不建议照搬**
  1. 不照搬单体二进制 / 零声明依赖——那是商业分发产物，本项目早期依赖透明更利协作审计。
  2. 不照搬它的自研 Ink 引擎、NAPI 原生模块、playwright/sharp 等重外围——这些对应 claude-code 的具体能力（TUI/音频/浏览器/图像），属典型过度工程风险点，本项目按实际工具需求**按需引入**。

---

## 6. 一句话结论

源码核实后，Claude Code 仍是 `build_vs_reuse_boundary.md` 全部原则的最纯粹实证——**循环 + 工具协议 + 权限/安全 + 扩展加载器自研，LLM/MCP SDK + shell + 检索 + 遥测复用**——但修正了上一版的一处实质误判：**LLM 接入不是"无抽象层"，而是一层自研的"同厂商多部署通道" provider-switch（first-party/Bedrock/Vertex/Foundry）**。对本项目最有价值的新增可借鉴点是 §2.3 的**管控工具化 + fail-closed 默认 + LLM 危险分类器**，这正是本项目"误操作防护"第一设计原则缺的那块工业级落地范式。
