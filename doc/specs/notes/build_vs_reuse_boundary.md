# 自研 vs 复用 边界标准

> 最后更新：2026-06-18（三份源码级实证调研后重写）
> 性质：横切的工程决策原则，供各版本选型时参考。
> 实证依据：`notes/claude_code_build_vs_reuse_study.md`、`notes/openclaw_build_vs_reuse_study.md`、`notes/openharness_build_vs_reuse_study.md`（三份均为可点开核对的 file:line 级调研）。

面对"这部分自己写还是用现成轮子"的反复抉择时，用本文给出的标准判断。结论来自对三个工业级 agent 工具的源码级横向考察（见 §4），核心一句话：

> **控制流（循环）+ 扩展面（契约/注册表）+ 管控（确认/安全/停止）自研，模型接入与外围集成复用。** 三个被逐文件核实过的产品高度一致地这样切，这不是重复造轮子，而是把控制权留在自己手里、把没有差异化的脏活外包出去。

> **本次重写相对上一版的两处实质升级**（来自源码核实）：
> 1. 边界不是"内核 vs 外围"两层，而是**至少三层**——循环、契约/注册表、外围实现。**真正的护城河是中间那层"自研契约 + 注册表"**，上一版把它隐含进了"内核"。见 §2、§4。
> 2. "复用"不是一个动作，而是**三档**——pip/npm 依赖官方 SDK、vendor 复制源码、包 CLI 工具。选哪档取决于"要不要改源码 / 要不要锁版本"。见 §3.3。

---

## 1. 判定标准（决策时逐条问）

对任何一个"自研 vs 复用"的取舍，按以下四问判断，**任一命中"倾向自研"即倾向自研**：

| # | 判据 | 倾向自研 | 倾向复用 |
|---|---|---|---|
| 1 | **是不是控制权所在？** 误操作防护、确认、日志、停止条件等安全/管控逻辑是否经过它？ | 是 → 自研 | 否 |
| 2 | **是不是产品差异化？** 它是否承载本项目的核心价值（电商领域抽象、工作流模板、确认安全语义）？ | 是 → 自研 | 否 |
| 3 | **轮子是否带来不可控的抽象？** 现成框架是否会把核心循环藏在它的抽象之下，让你看不清、改不动？ | 是 → 自研 | 否 |
| 4 | **维护成本是否高且无差异化？** 是否是量大、易变、纯对接性的脏活（多 provider、多平台、多渠道适配）？ | 否 | 是 → 复用 |

经验法则：**循环、契约、管控自己写，接入和集成尽量买。** 判据 1–3 守住"该自研的"，判据 4 圈出"该复用的"。

> **管控的落地形态（三份调研一致的强建议）**：判据 1 命中的"管控"不要写成散在循环里的 if，而要做成**工具契约的一等结构化成员**，且**默认 fail-closed**。Claude Code 的 `Tool` 接口把 `isReadOnly`/`isDestructive`/`isConcurrencySafe`/`checkPermissions` 都做成成员、构造器默认按"会写、不可并发"兜底；openclaw 把 `beforeToolCall`/`afterToolCall` 做成循环的一等 hook、策略在上层注入。本项目对应：工具注册表的 `kind: read|write` 字段 + 写工具唯一通路是确认节点——这就是 fail-closed 的最小形态，方向已对，后续按需增字段即可。

---

## 2. 各层的默认边界

按本项目架构分层（见 `CLAUDE.md` 概念分层 + `arch&plan/v0.0.1_implementation_plan.md` §2 最小落地）给出默认取舍。新版本选型时以此为起点，有特殊理由再偏离。

| 层 | 默认 | 说明 |
|---|---|---|
| **Agent 循环（控制流）**（对话历史、turn 推进、停止条件、工具分派） | **自研** | 控制权所在 + 第一设计原则（误操作防护）的落地点。绝不交给框架。三个样本全部手写 async 循环、零编排框架。 |
| **接入契约 + 注册表（扩展面）**（工具契约、provider 接入点、注册表） | **自研** ★新拆出 | **真正的护城河结构**。它决定外围能多便宜地接进来、控制权（安全 hook）卡在哪。与循环职责不同：循环是控制流，契约/注册表是扩展面。本项目 v0.0.1 只需单条目注册表，但**这一层要从一开始就存在**，否则将来加 provider/渠道会侵入循环。 |
| **管控（确认/安全/停止）** | **自研，且做成契约一等成员** | 见 §1 注。fail-closed 默认 + 写工具唯一通路是确认节点。 |
| **意图理解 / 工具参数生成** | **委托 LLM** | 用 LLM 原生 function calling，不自建 NLU/语义分类层。见 `version_specs/v0.0.1.md` §2.0。 |
| **LLM 接入** | **复用 SDK** | 直接用官方 provider SDK。是否上抽象层、上哪种，见 §3.1。 |
| **电商领域抽象 / 工作流模板 / 确认安全语义** | **自研** | 产品护城河，差异化所在。 |
| **平台适配层**（ERP / 速卖通 / 渠道对接） | **复用为主** | 量大、易变、纯对接，买现成 SDK，别自研。本项目这一层将来依赖会很多很杂，属正常。抽象自研、实现包 SDK（三个样本的渠道层都这么切）。 |
| **运行时 / 沙箱**（如需隔离执行不可信代码） | **复用**（Docker / srt 等） | 见 §3.2。本项目当前无此需求。 |
| **基础设施**（HTTP、序列化、日志库、CLI 框架） | **复用** | 标准库 / 成熟轮子，无差异化。 |

---

## 3. 三个会因项目阶段而变的"变种维度"

业内的分歧**不在"循环/契约/管控要不要自研"**（这点三个样本高度一致），而在以下三处。本项目按当前阶段定档，随需求演进再调。

### 3.1 LLM 接入抽象的厚薄 —— 要分两问看（Claude Code 调研校准）

上一版把这维度简化成"单 provider vs 多 provider"，源码核实后发现要拆成两个独立的问题：

- **问①：是否跨厂商？**（OpenAI vs Anthropic vs Gemini 抹平成一套调用）
  - 是 → 才需要 litellm 这类**跨厂商中间层**。
  - 否 → 不需要。Claude Code 永远是 Claude，所以**没有** litellm。
- **问②：是否跨部署通道？**（同一模型的直连 / Bedrock / Vertex / Azure）
  - 是 → 自研一层薄 provider-switch（按 env 选官方 SDK 变体，**都返回同一协议类型**）。Claude Code 正是如此（first-party/Bedrock/Vertex/Foundry，`services/api/client.ts`）。
  - 否 → 直贴单个官方 SDK。

**本项目当前定档**：两问都答"否"——单厂商（国产模型）、单部署通道、走 OpenAI 兼容接口。**直贴官方 `openai` SDK，`base_url`+`model`+`apiKey` 全走配置**（呼应 `v0.0.1.md` 最小依赖，实现计划 §4.6）。
**演进路径预判**：将来若要服务"自带 AWS/Azure/GCP"的企业客户，参照物**不是 litellm，而是 Claude Code 这种同厂商多通道 switch**。OpenHarness 给的轻量版是"注入式协议 + 数据驱动探测表 + 几个 client"（`api/registry.py`）——provider 数量有限时不必做成可扩展注册中心。提前知道这条路径，但不提前实现。

### 3.2 运行时 / 沙箱的自建程度

- 需隔离执行不可信代码 → 复用 Docker / srt 等做运行时（OpenHarness 双后端：包 `srt` CLI + 自建 Docker session；Claude Code 也走 sandbox-runtime）。
- 不需隔离 → 直接跑在本机进程。

**判据：是否要隔离执行不可信代码。**
**本项目当前定档**：无此需求，不投入。

### 3.3 "复用"的三档方式 —— 不是非依赖即自研（OpenHarness 调研新增）

确定"该复用"之后，还要选**怎么复用**。三个样本展示了三档，按"可控性需求"递增：

| 档 | 形态 | 何时用 | 样本 |
|---|---|---|---|
| **依赖** | pip / npm 直接装官方 SDK | 上游成熟、接口稳、不需改源码 | Claude Code 装 `@anthropic-ai/*`、`@modelcontextprotocol/sdk`；OpenHarness 装 `anthropic`/`openai`/`mcp` |
| **vendor** | 复制源码进仓库 + 记录 UPSTREAM commit | 上游够好但需改源码 / 锁版本 / 怕上游 break | OpenHarness 把整个消息渠道层从 `nanobot` 复制进来，只写一个 `ChannelBridge` 胶水 |
| **包 CLI** | 调用外部命令行工具 | 能力是个 CLI、无库形态 | Claude Code 调系统 `rg`（ripgrep）；OpenHarness 包 `srt` |

**判据：要不要改它的源码 / 要不要锁死版本。** 都不要 → 依赖；要改/要锁 → vendor；它本身是 CLI → 包 CLI。
**对本项目的意义**：将来接 ERP/渠道 SDK 时，记住"自研 vs 依赖"之外还有 **vendor** 这第三选项——当某平台 SDK 够用但需要打补丁、或上游不稳时，vendor 比直接依赖更可控。

---

## 4. 业内横向对照（结论依据）

三个被**逐文件核实**的工业级 agent 工具，**没有一个把循环/契约/管控交出去，也没有一个用 LangChain/LangGraph 这类重编排框架**。一致的模式：自研薄循环 + 自研契约/注册表 + 自研管控 + 复用 LLM 接入 + 复用基础设施。

| 产品 | 语言 | 循环 | 契约/注册表 | 管控/安全 | LLM 接入 | 重编排框架？ |
|---|---|---|---|---|---|---|
| **Claude Code** v2.1.88 | TS | 自研 async generator 状态机（`query.ts`） | 自研 `Tool` 接口 + 注册表（`Tool.ts`/`tools.ts`） | 自研多层权限 + LLM 危险分类器 + fail-closed 默认 | 自研薄 provider-switch（同厂商 4 通道）+ 复用 4 个官方 SDK | 否 |
| **openclaw** | TS/Node | 自研事件流循环（`agent-loop.ts`） | **自研双层**：API 注册表（按协议族分发 wire）+ 插件契约（60+ 方法 host API） | 自研 `beforeToolCall`/`afterToolCall` hook（契约在 core，策略在上层 runtime） | 内置 wire（按 API 协议族复用）+ 插件壳（auth/catalog），144 extensions 包官方 SDK | 否 |
| **OpenHarness** | Python | 自研单文件 async 循环（`engine/query.py`） | 自研 `BaseTool`（pydantic）+ 手动注册表 | 自研 `PermissionChecker`（模式+fnmatch规则+硬编码敏感路径不可绕过） | 自研薄协议 + 直接包 `anthropic`/`openai` SDK + 数据驱动探测，无中间层 | 否 |

### 三个关键观察

1. **真正的护城河是循环与外围之间那层"契约 + 注册表"**（openclaw 最清楚：四层切分 `循环 → 契约/注册表 → 插件实现 → vendor SDK`）。它决定外围接入成本（openclaw 用"按 API 协议族分发"把多 provider 成本压到趋零）和控制权卡点。本项目 §2 把这层从"循环"里显式拆出，就是吸收这一点。
2. **依赖多 ≠ 没自研内核。** openclaw `package.json` 110KB、OpenHarness 装了 slack/telegram/discord/lark 一堆渠道库——但依赖全堆在最外层（contribution/extension 层），不在循环/契约层。这正是"外围尽量买、核心自己控"的实证。
3. **管控做成契约成员 + fail-closed，而非散在循环。** Claude Code 的 `Tool.ts` 默认 `isReadOnly:false`/`isConcurrencySafe:false`（最危险假设兜底）；OpenHarness 把 `.ssh/`、`.aws/credentials` 做成**不可绕过**的硬编码禁区。这是本项目"误操作防护"第一设计原则缺的工业级落地范式——呼应 Anthropic《Building Effective Agents》"别让框架抽象遮住循环"。

---

## 5. 对本项目的结论

1. **自研薄循环 + 契约/注册表 + 管控** = 主流路线，不是重复造轮子。`v0.0.1.md` 方案 A + 实现计划 §4.1 即此路线，且与三个样本同构。
2. **接入契约/注册表这一层从一开始就要有**（哪怕只有单条目）：把 LLM client 做成可注入引用、工具注册表带 `kind` 字段——循环不直接认 provider、不直接调 handler。将来加 provider/渠道零侵入循环。
3. **管控做成契约一等成员 + fail-closed**：`kind: read|write` + 写工具唯一通路走确认节点，已是正确最小形态。后续若工具变多，借鉴 Claude Code 的"只读并行 / 写串行"分区并发 + 危险命令小模型分类 + 拒绝累计回退人工（详见 `claude_code_build_vs_reuse_study.md` §2.2/§2.3）。
4. **LLM 接入复用 SDK**：单厂商单通道直贴官方 `openai` SDK，跨厂商中间层（litellm）和同厂商多通道 switch（Claude Code 式）都留到需要时再加（§3.1）。
5. **将来的 ERP / 渠道适配层依赖会很多很杂，属正常**：抽象自研、实现复用；复用时记得"依赖 / vendor / 包 CLI"三档按可控性需求选（§3.3）。
6. **真正自研的差异化**在电商领域抽象、工作流模板、确认/安全的业务语义——护城河在领域形态与那层契约，不在循环本身。

> 各样本的详细可借鉴清单（含 file:line）见三份调研：管控工业化范式看 `claude_code_*`，契约/注册表分层看 `openclaw_*`，轻量落地与 vendor 策略看 `openharness_*`。
