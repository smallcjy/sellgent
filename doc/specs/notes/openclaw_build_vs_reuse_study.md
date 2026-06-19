# 架构借鉴：openclaw 的自研 / 复用边界

> 调研日期：2026-06-18
> 性质：参考代码挖掘报告。结论用于校准本项目的 `build_vs_reuse_boundary.md`，供后续开发选型参考。
> 关系：本文是 `build_vs_reuse_boundary.md` §4 表格里 "openclaw" 那一行的源码级展开与修正。

## 调研对象
- 参考项目：**openclaw**（`C:\D盘\Project\agents\openclaw`），TS/Node monorepo（pnpm workspace）。
- 为什么选它：它是"薄自研内核 + 海量可插拔外围"这一模式做到极致的实证——`extensions/` 下有 **144 个条目**，几乎所有 LLM provider、消息渠道、媒体能力都是插件。本项目最关心的正是"循环/管控自研、接入/集成复用"这条线怎么落地。
- 调研方法：先读顶层 `pnpm-workspace.yaml` + 目录地图定边界，再深读 `agent-core/agent-loop.ts` 与 `llm-runtime/api-registry.ts` 两个核心接缝，三路子代理并行追 provider / plugin / channel-tool-security 三个子系统，最后回到源码逐条核对子代理结论。

---

## 一句话结论

> **openclaw 把"边界"切得比通常理解的还细：不是"内核 vs 外围"两层，而是"自研循环 → 自研契约/注册表 → 插件实现 → 复用 SDK"四层。** 控制权（循环、工具执行、确认/安全 hook、契约定义、注册表）全部自研且留在进程内；vendor SDK 只在最外缘被插件包住。`package.json` 110KB、依赖极多，但依赖全堆在第四层。

这印证并**细化**了本项目 `build_vs_reuse_boundary.md` 的核心判断——但有一个值得吸收的修正（见末节"对边界标准的修正"）。

---

## 它是怎么做的（四层边界，自内向外）

### 第 1 层 · Agent 循环 —— 纯自研

`packages/agent-core/src/agent-loop.ts:258` `runLoop()` 是手写的事件流循环：

- **结构**：外层循环处理 follow-up/steering 消息，内层循环处理 tool call 批次。`agent-loop.ts:274`（outer while）/ `:278`（inner while）。
- **事件模型**：循环不直接返回结果，而是 push 事件到一个自研 `EventStream`（`agent-loop.ts:217` `createAgentStream`，复用自 `@openclaw/llm-core` 的 `EventStream`）。事件类型 `agent_start / turn_start / message_* / tool_execution_* / turn_end / agent_end`。这与 OpenHands 的 Action/Observation 事件流是同一思路。
- **provider 不在循环里**：循环通过注入的 `streamFn` 拿模型输出（`agent-loop.ts:419` `resolveAgentCoreStreamFn`，`:425` 实际调用）。循环代码完全不知道是哪家模型——这是第 1 层与第 3 层的接缝。
- **工具执行自研**：`executeToolCalls`（`:497`）区分顺序/并行（`:526` vs `:622`），并行模式仍保持结果有序（`:682` `Promise.all` 后按序产出）。

### 第 2 层 · 管控 hook（确认 / 安全 / 停止条件）—— 自研，且是循环的一等公民

误操作防护不是外挂，而是循环里写死的 hook 调用点：

- **`beforeToolCall`**（`agent-loop.ts:831`）：工具执行前调用，返回 `{ block: true, reason }` 即拦截。本项目"人工确认拦截"对应的就是这个点。
- **`afterToolCall`**（`agent-loop.ts:926`）：结果后处理。
- **停止条件**：`shouldStopAfterTurn`（`:362`）、tool 可声明 `terminate`（`:725` `shouldTerminateToolBatch`，全部 terminate 才停）。
- **上层把安全策略接到这个 hook 上**：openclaw 在 `src/agents/agent-tools.before-tool-call.runtime.ts` 注入审批处理器——做 exec 审批、loop 检测（`detectToolCallLoop`）、沙箱写盘策略（`src/agents/sandbox-tool-policy.ts`）、SSRF 校验（`packages/net-policy` + `src/infra/net/ssrf.ts`，按 RFC1918/loopback/cloud-metadata 分类拦截私网与元数据 IP）。
- **关键观察**：`agent-core` 只定义 hook 契约，**不实现任何具体安全策略**。策略全在上层 runtime。循环层保持纯净，管控语义可替换。

### 第 3 层 · 契约 + 注册表 —— 自研（这是真正的护城河结构）

openclaw 把"扩展点"做成两套独立的自研契约 + 注册表。这是最值得借鉴的设计：

**(a) API 注册表（wire 层 / streamFn 接缝）** —— `packages/llm-runtime/src/api-registry.ts`
- 一个 `Map<api-id, {stream, streamSimple}>`（`api-registry.ts:50`）。
- `registerApiProvider({api, stream, streamSimple}, sourceId)`（`:77`）注册；`getApiProvider(model.api)`（`:93`）按模型的 `api` 字段查。
- `wrapStream`（`:52`）在调用前断言 `model.api === api`，类型不匹配直接抛错。
- 循环拿到的 `streamFn` 就是从这个表里按 `model.api` 取出的——**核心按"API 协议族"分发，而非按 vendor 名**。OpenAI-compatible 的一堆 provider 共用同一个 stream 实现。

**(b) 插件契约（provider/channel/tool/... 接入层）** —— `src/plugins/types.ts` + `src/plugin-sdk/`
- 插件用 `definePluginEntry({ id, name, register(api) })`（`src/plugin-sdk/plugin-entry.ts:218`）声明。
- `register(api)` 收到一个 **60+ 方法的 host API**：`registerProvider / registerChannel / registerTool / registerCommand / registerHook / registerModelCatalogProvider / registerSpeechProvider ...`。这是"贡献点注册表"模式（contribution registry）——插件在 load 阶段同步调用 `registerX()` 往全局注册表塞能力。
- **provider 插件**（`ProviderPlugin`，`src/plugins/types.ts:1248+`）是 hook 集合：`auth / catalog / resolveDynamicModel / normalizeResolvedModel / normalizeConfig / resolveConfigApiKey`。注意它**只管 auth/目录/配置/模型规范化，不管 wire 流**——wire 流在第 3(a) 层。

### 第 4 层 · 插件实现 + vendor SDK —— 复用

- **144 个 extensions**：LLM provider（anthropic、google、cohere、deepseek、groq、bedrock…约 40 个）、消息渠道（discord、feishu、line、imessage、matrix、teams、irc…）、媒体、搜索（brave、exa、firecrawl）等。
- **渠道复用官方 SDK**：discord → `discord-api-types`+`ws`；feishu → `@larksuiteoapi/node-sdk`；line → `@line/bot-sdk`；WhatsApp → `baileys`。渠道抽象自研（`src/channels/message/types.ts:396` `ChannelMessageAdapterShape`，四个面：send/durableFinal/live/receive），实现包官方 SDK。
- **一个反直觉的发现**：`extensions/anthropic/` **不 import `@anthropic-ai/sdk`**。vendor SDK 只在 **core** 的 `src/llm/providers/anthropic.ts:2` 被引入，由 `src/llm/providers/register-builtins.ts:343+` 批量注册进 API 注册表。extension 只负责 anthropic 的 auth / catalog / Claude-CLI 凭据复用 / 模型规范化 / stream-wrapper（beta header、service tier、fast mode）。
  → **wire 协议实现（含 vendor SDK）是内置在 core 的、按 API 协议族复用的；extension 是这家 provider 的 auth/目录/配置壳。** 二者解耦。

---

## 为什么这么设计（意图与权衡）

- **"按 API 协议族分发"而非"按 vendor 分发"**（`api-registry.ts` 的 `model.api` 键）：让 ~40 个 provider 里大量 OpenAI-compatible 的只需贡献 config + auth，复用同一份 stream 实现。这是把"多 provider 脏活"的边际成本压到接近零的关键设计。*（事实，由注册表键与 register-builtins 批量注册推断意图）*
- **provider = auth/catalog 壳，API = wire 实现，二者分离**：换 base_url / 自建网关 / OpenAI 兼容服务时，往往只动 provider 层不动 wire 层。*（推断，依据 anthropic extension 不含 SDK 而 core 含）*
- **插件无沙箱、全 host API**（`src/plugin-activation-boundary.test.ts` + `api-builder.ts` 的 noop stub）：插件是被信任的进程内代码，边界靠"host 能把某个 `registerX` 换成 noop 来禁用某类贡献"，而非能力白名单。权衡是**组合性优先于隔离性**——可以这么做是因为插件来自自有 monorepo，非第三方上传。*（事实 + 意图推断）*
- **管控 hook 契约在 agent-core，策略实现在上层 runtime**：循环可单独测试、可复用，安全语义可按部署形态替换。*（事实，依据 agent-core 不含具体策略）*

---

## 与当前项目（sellgent）的对比

| 维度 | openclaw | sellgent 现状/计划 | 差异判断 |
|---|---|---|---|
| Agent 循环 | 自研事件流循环 + 注入式 streamFn | 计划自研薄循环（specs v0.0.1 方案 A） | **一致**，openclaw 是放大版样板 |
| 确认/安全 | 循环内 `beforeToolCall`/`afterToolCall` hook，策略在上层 | 第一设计原则=误操作防护 | **一致**，可直接借鉴 hook 切法 |
| LLM 接入 | 双层：API 注册表（wire）+ provider 插件（auth/catalog） | v0.0.1 单 provider 直贴官方 SDK | openclaw 重得多——本项目当前**不需要**这套 |
| 渠道/平台 | 144 插件，包官方 SDK | 将来 ERP/速卖通适配层 | **一致方向**：抽象自研、实现包 SDK |
| 插件隔离 | 无沙箱、全 host API（自有 monorepo 才敢） | 无此需求 | openclaw 特有，**不照搬** |

---

## 借鉴建议

**可直接借鉴（现在就用）：**
- **事件流循环骨架**：`runLoop` 的"外层 follow-up / 内层 tool-call 批次 + 全程 emit 事件"结构，是单 provider 也成立的最小形态。事件类型表（`agent_start…agent_end`）可几乎照抄。
- **管控 hook 的切法**：`beforeToolCall` 返回 `{block, reason}` 拦截、`shouldStopAfterTurn`、tool 的 `terminate` 标志——本项目"人工确认 + 停止条件"直接对应。把契约放在循环层、策略放在上层，是干净的解耦。
- **streamFn 注入接缝**：循环不认 provider，只调注入的 `streamFn`。即便 v0.0.1 单 provider，也按"循环持有一个 `streamFn` 引用"来写，将来加 provider 零改动循环。

**需改造适配（理解思路，简化落地）：**
- **API 注册表（按协议族分发）**：openclaw 的双层（API 注册表 + provider 插件）是为 40 provider 准备的。本项目 v0.0.1 **不要上双层**，但保留它的"种子"——把 streamFn 做成一个 `Map<providerId, streamFn>` 的单条目即可，等真有第二个 OpenAI-compatible provider 时再升级为"按协议族复用 wire"。

**不建议照搬（openclaw 特有耦合 / 过度工程）：**
- **144 插件 + 60 方法 host API + 插件清单(`openclaw.plugin.json`) + 契约版本协商**（`packages/plugin-package-contract`）：这是给"插件生态 + 跨版本兼容"准备的重型基础设施，本项目无插件生态需求，照搬即过度工程。
- **无沙箱全 host API 模型**：openclaw 敢这么做是因为插件全来自自有 monorepo。本项目若将来引入第三方扩展，反而要比它更收紧。
- **媒体/语音/视频等数十条 provider 线**：与本项目电商领域无关。

---

## 对本项目边界标准的修正（回写 `build_vs_reuse_boundary.md` 的建议）

`build_vs_reuse_boundary.md` 把边界描述为两层（"内核自研 / 外围复用"）。openclaw 源码显示更精确的是**四层**，其中第 3 层"契约 + 注册表"是被原文档隐含进"内核"、但其实独立且最关键的一层：

> **真正的护城河不是循环本身，而是循环与外围之间那层"自研的契约 + 注册表"。** 它决定了外围能多便宜地接进来（openclaw 用"按 API 协议族分发"把多 provider 成本压到趋零），以及控制权（安全 hook）卡在哪。

建议在 `build_vs_reuse_boundary.md` §2 的分层表里，把"Agent 循环"与"接入契约/注册表"显式拆成两行——循环是控制流，契约/注册表是扩展面，二者都自研但职责不同。本项目 v0.0.1 可以只做单条目注册表，但**这一层要从一开始就存在**，否则将来加 provider/渠道会侵入循环。

---

## 关键代码位置索引（可点开核对）

- 自研循环：`packages/agent-core/src/agent-loop.ts:258`（`runLoop`）、`:274`/`:278`（双层 while）、`:497`（工具执行）、`:622`（并行）
- 管控 hook：`agent-loop.ts:831`（beforeToolCall）、`:926`（afterToolCall）、`:362`（shouldStopAfterTurn）、`:725`（terminate）
- streamFn 接缝：`agent-loop.ts:419`/`:425`
- API 注册表（wire 分发）：`packages/llm-runtime/src/api-registry.ts:50`（Map）、`:77`（register）、`:93`（按 model.api 查）
- 内置 wire 实现 + vendor SDK：`src/llm/providers/anthropic.ts:2`（import `@anthropic-ai/sdk`）、`src/llm/providers/register-builtins.ts:343+`
- 插件契约：`src/plugin-sdk/plugin-entry.ts:218`（definePluginEntry）、`src/plugins/types.ts:1248+`（ProviderPlugin）、`:2611+`（host API）
- 插件加载生命周期：`src/plugins/discovery.ts` → `manifest-registry.ts` → `loader.ts:1801`（activatePluginRegistry）
- 渠道抽象：`src/channels/message/types.ts:396`（ChannelMessageAdapterShape）、`adapter.ts:25`
- 工具契约：`src/tools/types.ts:47`（ToolDescriptor）、`src/tools/planner.ts`（buildToolPlan）
- 安全：`src/agents/agent-tools.before-tool-call.runtime.ts`、`packages/net-policy/src/`、`src/infra/net/ssrf.ts`、`src/security/exec-filesystem-policy.ts`
