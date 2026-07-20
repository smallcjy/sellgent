# CLAUDE.md

## 项目

电商运营 Agent —— 将电商店铺日常运营（商品管理、订单处理）托管给自研 Agent，面向 B 端跨境电商卖家。

**产品最终目标**：构建一个具备运营能力、能管理**多平台多店铺**的电商运营智能体；**自身拥有 ISV 资质，直接调用各平台官方开放接口**。

**当前开发 / 测试载体**：Shopify development store（2026-06-25 起）。开发阶段先用 Shopify dev 官方开放接口（GraphQL Admin API）**验证智能体的运营能力**：dev store 免费、可重置、与生产隔离，是能反复安全跑真实读写的沙箱。**Shopify dev 是验证载体，不是最终生产目标**——最终目标是 ISV 资质下的多平台多店铺直连。


## 核心设计原则

> 这六条不是抽象信条——前五条是从三个工业级 OSS agent（Claude Code、openclaw、openharness）的源码级调研里反推、再结合本项目代码落地的工程决策；第六条是本项目在「上品」验证场景里自我诘问「agent 凭什么强过写死的脚本」反推出的立身判据。每条都标了「为什么」与代码锚点。横向证据见 `doc/specs/notes/*_build_vs_reuse_study.md`，综合判据见 `build_vs_reuse_boundary.md`。

1. **误操作防护优先（第一原则，唯一不可妥协项）**。
   - **为什么是红线**：本产品的写操作直接改真实店铺的价 / 库存 / 上下架，一次误批的代价是真金白银且常不可逆——这与 Claude Code 改文件、openharness 跑 shell 的"误删"风险同源，但金额属性让它更不能赌。三个参照项目无一例外把"绝不能碰的东西"做成**代码常量而非可配置规则**：openharness 把 `.ssh/`、`.aws/credentials` 硬编码进 `PermissionChecker`（`checker.py:88`，不可绕过），Claude Code 的 `.git/` / shell 配置即使在 bypass 模式也强制询问。本项目把这套"最后一道闸"对应到电商语义：库存清零、降价跌幅超红线阈值。
   - **怎么落地（已成结构保证，非散落 if）**：写工具的唯一通路是确认节点（fail-closed）。`src/agent/gate.ts` 的裁决管线是纯函数 `定级 → 硬门 → 策略 → 硬门后置改写`：命中敏感操作（`isSensitive`）即使策略判了 `auto_approve`，也被**后置强制改写**为人工二次确认（`gate.ts:146`，不变量 2「策略再宽松也打不穿」）。硬门阈值是内核常量 + 注入阈值，**Config 物理上引用不到禁用开关**（NF-7.2）。拿不准一律偏严兜底（`current` 查不到 → 当敏感，`gate.ts:95`）。落点：`src/confirm/`、`src/agent/gate.ts`、`src/agent/policy.ts`、`src/agent/rollback.ts`。

2. **LLM 做大脑不做手**。
   - **为什么**：三个参照项目都让模型走原生 function calling + 全 schema 化工具，模型只生成结构化参数、绝不直接吐 API 文档/原始请求体。理由是**可测性与防误操作**——确定性代码可单测、可在确认节点前拦截审查；让 LLM 直接拼 GraphQL/HTTP 则把不可控的自然语言塞进了写通路，既测不了也防不住。
   - **怎么落地**：LLM 负责理解意图、编排决策、生成工具参数；平台请求由适配器内的确定性代码翻译（`src/platform/*`，可单测）。管控钩子（`kind: read|write` + `baseRisk`）是工具注册表契约的一等成员（`src/tools/registry.ts`），写工具缺省 `baseRisk` 按 fail-closed 兜底 `medium`——直接对应 Claude Code `Tool.ts` 的 `isReadOnly`/`isDestructive` 默认 fail-closed 形态。

3. **工作流模板是核心价值**。
   - **为什么**：单次工具调用任何 agent 都能做，护城河在把"大促备货""竞品降价响应"等**多步运营 SOP 沉淀成可复用、带管控的模板**——这是面向 B 端卖家降低门槛的差异点，也是从"能调 API"到"会运营"的分界。
   - **现状**：领域线，v0.3.0 之后才做；当前只冻结其下层（内核 + 适配契约），不提前实现模板引擎。

4. **CLI 先行，UI 后补**。
   - **为什么**：参照项目（Claude Code、openharness）都先用 CLI 把内核 / 管控 / 工具协议压熟，UI 只是最外缘的呈现层。先做 CLI 能让"误操作防护""工具协议"这些硬核语义在最薄的壳里跑通、被自动化测试覆盖，避免 UI 工程量过早绑架内核设计。

5. **单平台打透再扩展（护城河是中间那层「自研契约 + 注册表」）**。
   - **为什么**：openclaw 的源码揭示真正的护城河结构不是"内核 vs 外围"两层，而是"自研循环 → **自研契约/注册表** → 插件实现 → 复用 SDK"四层——控制权全留在进程内，vendor SDK 只在最外缘被包住（`openclaw_build_vs_reuse_study.md` §3）。本产品最终要管多平台多店铺、且自身持 ISV 资质直连官方接口，若不先把适配边界压到"零平台渗漏"就扩展，每接一家都会污染内核。
   - **怎么落地**：先定唯一一条平台适配契约 `ProductStore`（`src/domain/productStore.ts`），冻结前先用**形态截然不同**的两种平台协议交叉验证它不漏平台细节——Shopify（GraphQL / token）与一类 ERP 式 form 表单 / MD5 签名接口分属两种异构形态，契约能同时罩住两者才算够"干"。冻结后，换平台只换 `createKernel` 注入的 `store` 实例 + 配置开关，内核 / 工具 / 管控 / 回滚 / trace 零改动。当前代码内实现 = Shopify（真实 GraphQL/token）+ Mock（内存）；后续接新平台只新增一个 `ProductStore` 实现。

6. **Agent 是动态编排 + 结果整合，不是被 LLM 包装的脚本（立身判据，决定这个产品到底值不值得存在）**。
   - **为什么是红线**：本条源于一次诚实诘问——「就上品这一件事，本 agent 和一个写死的一键上品脚本到底差在哪」。结论是：agent 相对脚本的**全部**优势，只在三个维度成立——① 输入多变 / 非结构化（靠 LLM 翻译，而非程序员堆 if-else 或强制结构化输入）；② 任务空间开放、操作会不断组合（agent 接管**编排决策**本身，而非把「此刻跑哪个脚本、传什么参数」留给人）；③ 操作高风险 / 不可逆（有可理解语境的确认门 + 硬门兜底，而非脚本式「忠实执行包括忠实执行灾难」）。**任何一条被做没了，agent 就退化成一个更慢、更贵、会幻觉的脚本**。产品目标是「运营**托管**」——托管的本质恰是接管编排与整合，这是脚本结构上给不了的。这条不立住，前五条再工整也只是在精雕一个昂贵的脚本外壳。
   - **怎么落地（每建一个功能/模板都要自检）**：(a) **LLM 的活儿是「理解意图 → 动态选择并编排既有工具 → 整合多步结果」**，不是执行一条被写死的固定步骤序列——模板是「可编排单元 + 指南」（`WorkflowTemplate` 是只读结构化数据 + LLM 按 `get_workflow_template` 多轮编排既有工具，`src/tools/` 工作流工具），**绝不是**把步骤硬编码成 DSL / 状态机让引擎硬跑（降级 #52 明确不引；边界文档「不引重编排框架」）。(b) **确定性的归确定性工具，翻译 / 编排 / 整合的归 LLM**（承接原则 2）——算价、配物流参数、规则映射一律确定性代码，LLM 只做「脏的非结构化 → 干净结构化字段」的翻译与跨步骤编排整合，绝不让 LLM 算价 / 拼 API / 判定成败。(c) **警惕「固定套路化」滑坡**：当一个功能的输入被收敛到单一格式、流程退化成无分支的线性序列、且不含高风险不可逆动作时，它正在变成脚本——此时要么把三个维度中至少一个真实地保住（真实多变输入 / 开放意图 / 高风险确认门），要么诚实承认它就该是个脚本、不必套 agent。交付形态永远是「卖家用自然语言说要做什么 → agent 理解、编排、整合完成 → 每个高风险动作过确认门」，**不是**「一键 X」。

> 自研 vs 复用的横切原则：**循环 + 契约 / 注册表 + 管控自研，模型接入与平台适配实现复用，不引重编排框架。** 这条直接对应三个参照项目的共性——循环、工具协议、权限/安全自研，LLM/MCP SDK、shell、检索复用。详见 `doc/specs/notes/build_vs_reuse_boundary.md`。

## 架构

**概念分层**：用户层（CLI）→ Agent 内核层（循环 / 确认 / 管控 / 回滚 / trace）→ 电商领域抽象层（未建）→ 平台适配层（`ProductStore` 契约）→ 执行层（目标形态 = ISV 资质下各平台官方开放接口直连；当前 = Shopify dev GraphQL，未在写通路前均经确认门）。

**护城河是中间那层「自研契约 + 注册表」**：循环不直接认 provider / 平台，全经注入边界（`createKernel`）。换平台只换注入的 `store` 实例 + 配置开关，内核 / 工具 / 管控 / 回滚 / trace 零改动。

**代码落点**（`src/`）：

- `kernel/` —— 内核门面 + 唯一装配工厂 `createKernel`（v0.1.0 冻结）
- `agent/` —— 循环 `loop.ts`、确认门控 `gate.ts`、策略 `policy.ts`、回滚 `rollback.ts`、中断 `interrupt.ts`、会话历史 `history.ts`、拒绝累计 `rejectStreak.ts`
- `confirm/` —— 人工确认原语；`llm/` —— OpenAI 兼容 client + 韧性重试 + 流式
- `tools/` —— 工具注册表（`kind: read|write` + `baseRisk` 是契约一等成员）+ 三个第一方工具
- `domain/productStore.ts` —— **唯一一条平台适配边界**（契约）；`domain/product.ts`
- `platform/shopify/`（当前主战场）、`mock/`（无凭证 / CI / 安全回退）
- `logging/`（操作审计 `OperationLog`）、`session/`（会话持久化）、`trace/`（内核运行轨迹）、`config/`（统一配置）、`cli/`、`index.ts`（入口：读 config → 二选一造 store → `createKernel`）

## 开发流程

版本路线推进循环：**找最早未完成版本 → 需求规格 → 实现计划 → 代码实现 → 测试全绿 → 提交**。三件齐全（`doc/specs/version_specs/<vX>.md` + `doc/arch&plan/<vX>_implementation_plan.md` + git 提交）才算该版完成。

- 写**需求规格**（写什么 / 验收）：用 `version-spec-writer` skill，落 `doc/specs/version_specs/`。
- 写**实现计划**（技术选型 / 模块划分 / 任务分解）：用 `version-implementation-planner` skill，落 `doc/arch&plan/`。选型分歧用 `arch-reference-mining` skill 做源码级调研，结论带 `file:line`，落 `doc/specs/notes/<vX>_*_study.md`。
- 自动连续推进多版：`/advance-roadmap`（配 `/loop` 自定节奏）。
- **代码正确性 = 不可妥协硬闸门（全档不豁免）**：实现完必须跑通构建 + 测试（注入式打桩 + `node:test`，不依赖真实网络）。代码对错靠测试，这一条与人工审查政策无关，任何版本都不打折。
- **设计正确性 = 按「护城河邻近度」分三档审查（镜像运行时 `gate.ts` 裁决管线）**。运行时早已回答过「什么该人工确认、什么该自动放行」——`gate.ts` 对敏感写操作（护城河、不可逆）强制人工二次确认、其余 `auto_approve`。开发期的设计审查沿用同一策略，只在护城河附近花人力与 token，其余自动放行。分档与运行时同构，不是新规矩：
  - **护城河档（人工强制审查，阻塞进实现）**：设计触及 gate / 确认 / OperationLog / 回滚 / trace / 契约范式，**或**涉及不可逆架构决策（契约签名冻结、跨版本关键不变量、平台适配边界 `ProductStore`）。这一档由 `version-implementation-planner` 的开放问题定档步骤用 `AskUserQuestion` 让人拍板，人未确认不进实现。判据偏严兜底（原则 1）：拿不准某设计是否触及护城河，按「触及」处理，走人工。
  - **邻近档（自检强制、人工可选）**：不直接改护城河通路，但会喂给护城河管控颗粒度的领域加厚（新域字段/品类如何进 gate 定级、如何进 OperationLog 留痕）。这一档由 skill 的 self-check 清单机械核验（护城河 vs 通货分类、验收映射、简化点对账逐条过），产出交人工快速扫一眼即可，不强制逐行审。
  - **通货档（自动放行，不阻塞人工）**：领域语义翻译、单点工具、CLI 呈现、配置、纯机械改动。设计正确性由 self-check 清单 + 下游测试兜底，不设人工闸门。
- **平台协议事实是护城河档的邻居，按对应档处理**：接口字段名/形状/单位这类协议形态事实在动笔期用 `api-doc-browser` 核实（不推给冒烟），属邻近档自检范畴；真实数值/运行时行为仍走下方平台冒烟闸门。
- **平台接口冒烟为强制第二闸门**：新增 / 变更第三方平台 API 调用（新查询字段、新 mutation、新错误码分支）时，除常规 mock 测试全绿外，还必须在本地用真实凭证跑通对应平台目录下的 `smoke.test.ts`（`npm run test:smoke`）确认接口真实可落地，并把验证到的真实响应体经录制脚本（`record.ts` / `orderRecord.ts` 类，强制脱敏）固化为回归 fixture——不允许只凭手写猜测的 fixture 通过 mock 测试就视为该接口已完成。CI / 无凭证环境下 `npm test` 仍只跑 mock 套件（smoke 自动跳过），冒烟这一步是**人工本地执行**的强制前提，不是 CI 阻塞项。

**命令**：`npm start`（CLI）、`npm test`（`tsx --test`）、`npm run test:smoke`（真实网络冒烟，需凭证）、`npm run typecheck`、`npm run shopify:token`（换取 Shopify access token）。

## 关键文档

- [核心设计边界](doc/specs/notes/build_vs_reuse_boundary.md) —— 自研 vs 复用的横切工程决策原则（选型时先读）。
- [内核线路线](doc/specs/agent_kernel_roadmap_to_v0.1.0.md) —— v0.0.1 → v0.1.0（已收口）。
- [Shopify 线路线](doc/specs/shopify_dev_roadmap_to_v0.3.0.md) —— v0.2.1 → v0.3.0（进行中）。
- [降级功能总账](doc/specs/deferred_features.md) —— 各版「显式降级 / 本版不做」的单一台账，规划新版时先查这里挑该消化的项。
- [平台 API 信息知识库](doc/specs/notes/platform_api_reference.md) —— 各平台 API 版本 / 文档 URL / 协议形态 / 鉴权的单一事实来源（接平台 / 升级 API 版本时更新；只记形态不记凭证）。

## 约定

- **产品运行时呈现给用户的文本一律用英文**：CLI 输出、提示、确认预览、错误 / 进度 / loading 信息等。这与「文档和对话用中文」不冲突——前者管运行时 UI，后者管文档与对话。
- 文档中的相对日期写成绝对日期。
- **凭证安全（NF-3.1，跨版不破）**：API Key / token / Secret 等凭证只经环境变量注入，绝不硬编码、不入日志 / trace / UI / 错误提示 / 请求可见处。脱敏复用 `src/trace/redact.ts` / `safeMessage`；请求头绝不被序列化日志化。
- **文件变动（新增/更新）**文件过大时，分段写入，每次写入100-200行（使用update工具），避免整文件写入大文件（易触发输出截断）。
- **代码改动**：优先用局部编辑（search-and-replace）（update工具）做小范围修改，避免整文件写入大文件（易触发输出截断）。