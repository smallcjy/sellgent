# 架构借鉴：OpenHarness 的自研 / 复用边界

> 调研日期：2026-06-18
> 性质：参考代码挖掘报告。结论用于校准本项目的 `build_vs_reuse_boundary.md`，供后续开发选型参考。
> 关系：与 `openclaw_build_vs_reuse_study.md` 互为对照——openclaw 是 TS/重量级插件生态版，OpenHarness 是 **Python/轻量单包版**，二者验证同一条边界规律在不同体量下的表现。

## 调研对象
- 参考项目：**OpenHarness**（`C:\D盘\Project\agents\OpenHarness`），Python ≥3.10 单包（hatchling），`pyproject.toml` 自述为 "Open-source Python port of Claude Code"。
- 为什么选它：① 与本项目同为"Claude Code 形态"的 agent harness；② 体量比 openclaw 小一个量级（核心循环 1057 行 vs openclaw 的多包 monorepo），更接近本项目 v0.0.1 的现实规模——**它是"薄循环 + 复用"在小项目里怎么落地的更贴近样板**；③ 技术栈是 Python，便于和本项目（若用 Python）直接对照。
- 调研方法：顶层 `pyproject.toml` + `src/openharness/` 目录地图定边界 → 深读核心循环 `engine/query.py`（1057 行，逐行读完）→ 三路子代理并行追 provider / channels-swarm-mcp-plugins / tools-permissions-sandbox → 回源码核对子代理的薄弱论断（channels 厂商化、swarm 后端、plugins 清单）。

---

## 一句话结论

> **OpenHarness 印证了同一条边界规律，但比 openclaw 更"务实地复用"：核心循环 + 工具契约 + 权限/确认是自研且手写的；LLM 接入是"自研薄协议 + 直接包官方 SDK（anthropic / openai）"；而消息渠道这一整块外围，它干脆从 `nanobot` 项目整体 vendor（复制）进来，只写一个 `ChannelBridge` 做胶水。** 依赖清单短、外围靠 vendor/SDK 而非自研，是它和 openclaw（自研 144 插件契约）最大的风格差异。

对本项目的意义：**OpenHarness 证明了"循环/管控自研、外围尽量不自研"在小项目里完全可行，且比 openclaw 的重型插件契约更适合 v0.0.1 起步。**

---

## 它是怎么做的（按边界四块）

### 第 1 块 · Agent 循环 —— 自研、手写、单文件

`src/openharness/engine/query.py:633` `run_query()` 是一个手写的 async 生成器循环：

- **结构**：`while turn_count < max_turns`（`:700`）。每轮：auto-compact 检查（`:712`）→ 图片预处理（`:720`，非多模态模型把 image 转文字）→ 调 `api_client.stream_message()`（`:728`）→ 收 `final_message` → 若无 tool_uses 则结束（`:808`）→ 否则执行工具、把结果作为 user 消息追加（`:880`）→ 下一轮。
- **provider 不在循环里**：循环只持有一个注入的 `api_client`（`QueryContext.api_client`，`:141`），类型是 `SupportsStreamingMessages` 协议（`api/client.py:75`）。循环完全不认是哪家模型。**这就是 streamFn 接缝的 Python 版**。
- **事件流**：循环 `yield (StreamEvent, UsageSnapshot)` 元组（`stream_events.py` 定义 `AssistantTextDelta / AssistantTurnComplete / ToolExecutionStarted/Completed / StatusEvent / ErrorEvent`）。与 openclaw 的 EventStream、OpenHands 的 Action/Observation 同一思路。
- **工具并发**：单工具走顺序、即时 emit（`:821`）；多工具走 `asyncio.gather(..., return_exceptions=True)`（`:853`）。注释明确点出为什么用 `return_exceptions=True`——一个工具失败不能让兄弟协程被取消、留下没有 tool_result 的 tool_use（Anthropic API 会拒下一次请求）。这是**有意为之的设计决策，非历史包袱**。
- **韧性细节自研**：prompt-too-long → reactive compact 重试（`:768`）；max_tokens 被 provider 拒 → 解析错误里的上限自动降配重试（`:755`/`:103`）；空 assistant 消息直接丢弃（`:792`）。这些都是手写在循环里的鲁棒性逻辑。

### 第 2 块 · 管控（权限 / 确认 / 安全）—— 完全自研，在循环的工具执行点上

工具执行前在 `_execute_tool_call`（`query.py:887`）里串起三道关卡：

1. **PRE_TOOL_USE hook**（`:894`）：返回 `blocked` 即拦截。POST_TOOL_USE hook 在结果后（`:1007`）。本项目"人工确认拦截"对应点。
2. **PermissionChecker.evaluate()**（`:933`，实现在 `permissions/checker.py:75`）：自研的决策流水线，按序——硬编码敏感路径（`.ssh/`、`.aws/credentials`、`.gnupg/`，**不可绕过**）→ tool deny/allow list → fnmatch 路径规则 → command deny 模式（如 `rm -rf /`）→ 按 mode 决策。返回 `{allowed, requires_confirmation, reason}`。
3. **确认 prompt**（`:940`-`952`）：当 `requires_confirmation` 且配了 `permission_prompt` 回调，弹确认；用户拒则返回 error ToolResult。
- **权限模式**（`permissions/modes.py:8`）：`DEFAULT`（改动需确认）/ `PLAN`（禁所有改动）/ `FULL_AUTO`（全放行）。
- **判断**：权限层 100% 自研，规则语法是自定义 fnmatch + 硬编码敏感模式。没有引第三方策略引擎。

### 第 3 块 · 工具系统 —— 契约自研，约 85% 工具手写

- **契约**：`tools/base.py:35` `BaseTool` 定义 `name / description / input_model（pydantic）/ execute() / is_read_only() / to_api_schema()`。`ToolRegistry`（`:60`）是 dict 注册表。
- **注册**：**手动**，无自动发现。`tools/__init__.py:55` `create_default_tool_registry()` 显式实例化并 `register()` 每个工具；MCP 工具在有 manager 时动态注册。
- **广度**：44 个工具，几乎逐一对标 Claude Code（bash / file_read·write·edit / glob / grep / web_* / task_* / cron_* / agent / skill / enter·exit_plan_mode / worktree / send_message）。其中 `mcp_tool.py`、`lsp_tool.py`、`web_*`、`image_*` 是包外部能力，其余自研。
- **判断**：工具契约与绝大多数工具自研；少数包库。

### 第 4 块 · LLM 接入 —— 自研薄协议 + 直接包官方 SDK（关键对照点）

- **协议**：`api/client.py:75` `SupportsStreamingMessages`（一个 `stream_message(ApiMessageRequest) -> AsyncIterator[ApiStreamEvent]`）。事件类型 `ApiTextDeltaEvent / ApiMessageCompleteEvent / ApiRetryEvent`（`:49`-`:66`）。
- **四个具体 client**：
  - `AnthropicApiClient`（`client.py:117`）→ 包官方 `anthropic` SDK（`AsyncAnthropic`，`:12`）。
  - `OpenAICompatibleClient`（`openai_client.py:145`）→ 包官方 `openai` SDK（`AsyncOpenAI`，`:7`）。
  - `CodexApiClient`（`codex_client.py`）→ 裸 `httpx`，直连 `chatgpt.com/backend-api`（无 SDK）。
  - `CopilotClient`（`copilot_client.py:46`）→ 复用 `OpenAICompatibleClient`。
- **选型是数据驱动**：`api/registry.py` 有 30+ 条 `ProviderSpec`（name / keywords / backend_type / env_key），按"API key 前缀 → base_url 关键词 → 模型名关键词"探测优先级选 backend（`:399`）。`ui/runtime.py` 按 `backend_type` 实例化对应 client。
- **归一化**：Anthropic SDK 原样用；OpenAI client 里做双向格式转换（`_convert_messages_to_openai`，`openai_client.py:76`）。两个 client 各自把自家流格式解析成统一的 `ApiTextDeltaEvent / ApiMessageCompleteEvent`。
- **重试/用量在 client 内**，不在循环：各 client 自带指数退避重试（最多 3 次，yield `ApiRetryEvent`）；`usage.py` 只是 token 计数的 dataclass；`cost_tracker.py` 只累加 token，**无定价逻辑**。
- **判断**：自研薄协议抽象 + 直接包多家官方 SDK，**无 litellm / langchain 中间层**。这与 openclaw 的"按 API 协议族分发的双层注册表"是同一目标的轻量实现——OpenHarness 没有为 40+ provider 做注册表，而是"协议 + 数据驱动探测 + 4 个 client"够用即止。

### 外围 · 消息渠道 —— 整体 vendor（复制）自 nanobot，只写胶水

这是 OpenHarness 最值得本项目注意的复用决策：

- `channels/UPSTREAM` 文件明确记录：`bus/` 和 `impl/` 从 `github.com/nanobot-ai/nanobot`（commit `473ae5ef`，2026-04-05 同步）**整体复制**进来。
- `channels/impl/` 含 10 个平台实现：slack / discord / telegram / feishu / dingtalk / email / matrix / qq / whatsapp / mochat（+ base.py / manager.py）——全部 vendored。
- `channels/bus/`（vendored）是 asyncio 队列的消息总线（`InboundMessage` / `OutboundMessage`）。
- OpenHarness **自己只写了 `channels/adapter.py` 的 `ChannelBridge`**（`:29`）：把 vendored 的 `MessageBus` 接到自研的 `QueryEngine`——消费 inbound → 喂 `engine.submit_message()` → 把回复 publish 回 bus。
- **判断**：渠道层"几乎零自研"——整块 vendor + 一个胶水类。这是"外围尽量买/抄"的极端务实版。

### 其余外围速记

- **MCP**（`mcp/client.py`）：直接用官方 `mcp` Python SDK（`ClientSession` / `stdio_client` / `streamable_http_client`），不手搓协议。**复用**。
- **Sandbox**（`sandbox/`）：双后端——`srt`（sandbox-runtime CLI，包 `bwrap`/`sandbox-exec`）+ 自建 `DockerSandboxSession`（直接管容器生命周期，`docker_backend.py:61`，network=none、bind-mount cwd、资源限制）。`path_validator.py` 强制路径在 cwd 内。**半复用半自研**。
- **Swarm / 多 agent**（`swarm/`，约 4900 行）：**自研**。4 种后端 `BackendType = "subprocess" | "in_process" | "tmux" | "iterm2"`（`types.py:16`）；in-process 用 `contextvars` 做每-teammate 隔离；agent 间通信走**文件邮箱** `mailbox.py`（`~/.openharness/teams/.../inbox/` 下每条消息一个 JSON，用 exclusive file lock 原子写）；并行用 git worktree 隔离（`worktree.py` + `lockfile.py` + `permission_sync.py`）。
- **Plugins**（`plugins/`）：**自研、清单驱动**。`schemas.py:8` `PluginManifest` 声明 `skills_dir / tools_dir / hooks_file / mcp_file / commands / agents`。`bundled/` 为空（不自带插件）。比 openclaw 的"60 方法 host API + register hook"轻得多——是声明式清单而非编程式注册。

---

## 为什么这么设计（意图与权衡）

- **渠道整体 vendor 而非自研或依赖**：渠道是"量大、易变、纯对接"的典型脏活，且 nanobot 已经做好。vendor（而非 pip 依赖）让它能改源码、锁版本、不受上游 break。代价是要手动 sync（`UPSTREAM` 文件记录 commit）。*（事实 + 意图推断：vendor 比依赖多一层可控性）*
- **LLM 接入"够用即止"**：只做协议 + 4 client + 数据驱动探测，不做 openclaw 那种按协议族复用的注册表。因为目标 provider 数量有限（anthropic/openai-compat/codex/copilot），过度抽象无收益。*（推断，依据 registry 是探测表而非可扩展注册中心）*
- **重试/用量下沉到 client**：让循环保持纯净，只管"调一次、收事件"，provider 特有的退避/限流细节封在 client 里。*（事实）*
- **多 agent 用文件邮箱而非内存队列**：文件邮箱能跨进程（subprocess 后端）、可崩溃恢复、可被外部观察。代价是 IO 开销和需要文件锁。*（事实 + 意图推断）*
- **权限里硬编码敏感路径不可绕过**（`checker.py:88`）：把"绝不能碰的东西"做成代码常量而非可配置规则，是误操作防护的最后一道闸。*（事实，与本项目第一设计原则同源）*

---

## 与当前项目（sellgent）的对比

| 维度 | OpenHarness | sellgent 现状/计划 | 差异判断 |
|---|---|---|---|
| Agent 循环 | 自研单文件 async 生成器循环 + 注入 api_client | 计划自研薄循环（specs v0.0.1 方案 A） | **高度一致**，体量也接近，是最贴近的样板 |
| 确认/安全 | PermissionChecker（模式 + fnmatch 规则 + 硬编码敏感路径）+ 确认回调 + PRE/POST hook | 第一设计原则=误操作防护 | **一致**，可几乎照抄决策流水线骨架 |
| LLM 接入 | 自研薄协议 + 直接包官方 SDK + 数据驱动探测，无中间层 | v0.0.1 单 provider 直贴官方 SDK | **一致**，OpenHarness 是"未来加到几个 provider"时的轻量演进样板 |
| 工具系统 | BaseTool（pydantic input_model）+ 手动注册表 | 待定 | 可借鉴契约形状 |
| 渠道 | 整体 vendor nanobot + ChannelBridge 胶水 | 将来 ERP/速卖通适配层 | **方向一致**：外围别自研；vendor 是依赖之外的第三选项 |
| 多 agent | 自研 swarm（文件邮箱 + worktree） | v0.0.1 无需求 | 暂不相关 |

---

## 借鉴建议

**可直接借鉴（现在就用）：**
- **循环骨架**：`run_query` 的 `while turn → stream → 无tool则停 / 有tool则执行并追加结果`，加上"单工具顺序 / 多工具 gather(return_exceptions=True)"的并发处理，是单 provider 也成立的最小且健壮形态。`return_exceptions=True` 那个注释点出的坑（缺 tool_result 导致下次请求被拒）本项目一定会遇到，直接吸收。
- **权限决策流水线**：`PermissionChecker.evaluate()` 的"硬编码敏感路径（不可绕过）→ deny/allow list → 路径规则 → command 模式 → 按 mode 决策"分层，是把"误操作防护"落地的清晰模板。三模式（default/plan/full_auto）也可照搬。
- **注入式 api_client 协议**：哪怕 v0.0.1 单 provider，也按"循环持有一个满足 `stream_message` 协议的 client"来写——把 provider 彻底挡在循环外。将来加 provider 零改动循环。
- **重试/降配下沉到 client**：prompt-too-long reactive compact、max_tokens 自动降配重试这类 provider 韧性逻辑，封在 client / 服务层而非循环里。

**需改造适配（理解思路，简化落地）：**
- **数据驱动 provider 探测**（`registry.py` 的 ProviderSpec 表）：本项目单 provider 时不需要整张表，但可保留"用一个小 spec/config 决定实例化哪个 client"的种子，避免 if-else 散落。
- **渠道 vendor 策略**：将来接 ERP/渠道时，记住 OpenHarness 给的第三选项——**不是"自研 vs pip 依赖"二选一，还可以 vendor（复制源码 + 记录 UPSTREAM commit）**，当上游够好但需要改源码/锁版本时用。

**不建议照搬（OpenHarness 特有 / 当前过度工程）：**
- **swarm 多 agent（4 后端 + 文件邮箱 + worktree）**：约 4900 行，是给"并行多 agent 协作"准备的重型子系统。本项目 v0.0.1 无此需求，照搬即过度工程。
- **Docker / srt 沙箱**：本项目当前不隔离执行不可信代码（呼应 `build_vs_reuse_boundary.md` §3.2），不投入。
- **图片→文字预处理、autopilot、voice、vim 等**：与本项目电商领域无关的 Claude-Code 功能对标项。

---

## 对边界标准的印证与补充（回写 `build_vs_reuse_boundary.md` 的建议）

OpenHarness 与 openclaw 在**同一条边界规律**上完全一致：循环 + 管控自研、接入复用 SDK、外围不自研。但它补充了两点对本项目更实用的细节：

1. **"复用"有三档，不止两档。** 原文档把外围说成"复用 SDK"。OpenHarness 显示外围其实有三种处理：**直接 pip 依赖官方 SDK**（LLM、MCP）、**vendor 复制源码**（渠道 ← nanobot）、**包 CLI 工具**（沙箱 ← srt）。选哪档取决于"要不要改源码 / 要不要锁版本 / 上游成熟度"。建议在 `build_vs_reuse_boundary.md` §2 的"复用"列里把"vendor"作为依赖之外的显式选项补上。

2. **小项目不需要 openclaw 那层重注册表。** `openclaw_build_vs_reuse_study.md` 建议"契约+注册表这一层从一开始就存在"。OpenHarness 证明在 provider 数量有限时，**"注入式协议 + 数据驱动探测表"就是这一层的轻量形态**——不必做成可扩展的 host-API 注册中心。本项目 v0.0.1 取 OpenHarness 这一档即可，等真要做插件生态再向 openclaw 升级。

---

## 关键代码位置索引（可点开核对）

- 自研循环：`src/openharness/engine/query.py:633`（run_query）、`:700`（turn while）、`:728`（调 api_client）、`:808`（无 tool 则停）、`:821`/`:853`（单/多工具并发）、`:880`（结果回灌）
- 循环韧性：`:755`+`:103`（max_tokens 降配重试）、`:768`（reactive compact）、`:792`（空消息丢弃）
- 工具执行 + 管控：`query.py:887`（_execute_tool_call）、`:894`（PRE hook）、`:933`（permission evaluate）、`:940`（确认 prompt）、`:1007`（POST hook）
- 工具契约：`tools/base.py:35`（BaseTool）、`:60`（ToolRegistry）、`tools/__init__.py:55`（手动注册）
- 权限：`permissions/checker.py:75`（evaluate）、`:88`（硬编码敏感路径）、`permissions/modes.py:8`（三模式）
- LLM 协议 + client：`api/client.py:75`（SupportsStreamingMessages）、`:117`（Anthropic 包 SDK）、`api/openai_client.py:7`/`:145`（OpenAI 包 SDK）、`api/codex_client.py`（裸 httpx）、`api/registry.py:399`（数据驱动探测）、`api/provider.py:140`（is_model_multimodal）
- 渠道 vendor：`channels/UPSTREAM`（nanobot 来源记录）、`channels/adapter.py:29`（自研 ChannelBridge）、`channels/impl/`（10 平台 vendored）、`channels/bus/`（vendored 消息总线）
- MCP 复用：`mcp/client.py`（官方 mcp SDK）
- Sandbox：`sandbox/docker_backend.py:61`（自建容器）、`sandbox/adapter.py`（srt CLI 包装）、`sandbox/path_validator.py`
- Swarm 自研：`swarm/types.py:16`（4 后端）、`swarm/mailbox.py`（文件邮箱）、`swarm/worktree.py`、`swarm/in_process.py`（contextvars 隔离）
- Plugins 清单驱动：`plugins/schemas.py:8`（PluginManifest）
