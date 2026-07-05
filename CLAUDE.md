# CLAUDE.md

## 项目

电商运营 Agent —— 将电商店铺日常运营（商品管理、订单处理）托管给自研 Agent，面向 B 端跨境电商卖家。

**产品最终目标**：构建一个具备运营能力、能管理**多平台多店铺**的电商运营智能体；**自身拥有 ISV 资质，直接调用各平台官方开放接口**。

**当前开发 / 测试载体**：Shopify development store（2026-06-25 起）。开发阶段先用 Shopify dev 官方开放接口（GraphQL Admin API）**验证智能体的运营能力**：dev store 免费、可重置、与生产隔离，是能反复安全跑真实读写的沙箱。**Shopify dev 是验证载体，不是最终生产目标**——最终目标是 ISV 资质下的多平台多店铺直连。


## 核心设计原则

> 这五条不是抽象信条，是从三个工业级 OSS agent（Claude Code、openclaw、openharness）的源码级调研里反推、再结合本项目代码落地的工程决策。每条都标了「为什么」与代码锚点。横向证据见 `doc/specs/notes/*_build_vs_reuse_study.md`，综合判据见 `build_vs_reuse_boundary.md`。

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
- **唯一硬闸门 = 代码正确性**：实现完必须跑通构建 + 测试（注入式打桩 + `node:test`，不依赖真实网络）。设计对错靠文档审查，代码对错靠测试。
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