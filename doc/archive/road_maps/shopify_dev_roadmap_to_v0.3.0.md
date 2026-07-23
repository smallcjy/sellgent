# Shopify dev 适配 + 契约冻结版本路线（v0.2.1 → v0.3.0）

> 状态：草稿（讨论已收敛，待评审）
> 最后更新：2026-06-28
> 范围：**在 Shopify development store 这个安全沙箱里，接通真实平台适配器（读 + 写），让 v0.1.2 攒下却被卡住的真实写误操作防护链路端到端复验，并最终冻结平台适配契约**。
> 依据：`doc/specs/version_specs/v0.1.2.md`（写路径接真实 API 的需求，其复验被卡）、`doc/specs/notes/build_vs_reuse_boundary.md`（边界标准）、`doc/specs/deferred_features.md`（降级总账，尤其 #22 / #41 / #42）、`CLAUDE.md`（设计原则，尤其原则 1 误操作防护、原则 5 单平台打透）。

## 0. 这份路线在解决什么

### 0.1 触发：v0.1.2 的复验卡在「没有安全的真实环境」

到 v0.1.2（git `0e1034a`），真实平台适配器的 `setPrice` / `setStock` 真实写**代码已写完**，整版命题是「误操作防护第一次从 Mock 演练落到真实不可逆世界并复验」。但这个复验**事实上跑不起来**：

- **拿不到一个能安全反复试的真实开发账号**；
- **写操作直接打线上数据**——没有沙箱，任何真实写都改的是真经营数据，误操作防护的复验本身成了高危动作。

于是 v0.1.2 攒下的整条真实写安全链路（三态 executed/failed/unknown、超时标 unknown、不可逆安全拒绝、真实 before/after 留痕）**只在 stub / Mock 下被验证过，从没在一个真实平台的真实读写上跑通**。这正是本路线要解的事。

### 0.2 Shopify development store 解的是什么

Shopify 提供**免费、可重置、与生产隔离的 development store**，是一个真正的沙箱：真实的 GraphQL Admin API、真实的商品 / 库存 / 价格、真实的限流与错误语义，但**改坏了可以重置、不碰任何真经营数据**。它给本项目两样东西：

1. **一个能安全反复跑真实读写的执行环境**——让 v0.1.2 卡住的「真实写下误操作防护全链路复验」终于能跑通；也为将来的电商运营领域特性提供可迭代的沙箱。
2. **一个真实的平台适配器实现**——把 `ProductStore` 契约从「只跑过 Mock」推进到「跑过一个真实异构协议平台」。契约在 v0.1.x 设计期已对一类 ERP 式 form 表单 / MD5 签名协议形态做过交叉验证（见 git 历史与 `build_vs_reuse_boundary.md`），Shopify（GraphQL / token 鉴权 / cost-based 限流 / userErrors）与那一形态**截然不同**；契约能同时罩住这两种异构形态，是它够格冻结的诚实依据。

### 0.3 定位定档（本路线的前提，已与用户拍定）

- **Shopify = 开发 / 测试载体，不是最终生产目标。** 产品最终目标是 **ISV 资质下多平台多店铺直连官方开放接口**（CLAUDE.md 不变）。Shopify dev 用于快速迭代、验证智能体的电商运营特性。
- **本路线只在 dev 沙箱里把真实适配器接通并冻结契约**，不实现「Shopify 生产托管」（那不是产品目标）。

> **整条路线不破的核心定档**（与平台无关）：
> **写通路留在内核进程内的第一方工具**——改价 / 改库存仍是带 `kind` / `baseRisk` 契约的第一方工具，经 gate 定级 → 硬门 → 策略 → 分级确认 → `OperationLog` before/after → 回滚 → trace 完整链路，平台 API 调用只发生在确认节点**之后**、`ProductStore` 实现内部。**MCP / CLI 不进写通路。**

---

## 1. 路线总览

| 版本 | 主攻 | 核心交付（一句话） | 消化的延后项 / 落实原则 |
|---|---|---|---|
| **v0.1.2** ✅ | 写路径接真实 API | 改价 / 改库存真实写 + 幂等 + 三态 + 不可逆安全拒绝 | 已提交，但真实写复验卡在无安全环境（本路线的触发） |
| **v0.2.1** | Shopify dev 适配器（**读 + 写一把过**） | 新建 GraphQL 客户端 + token 鉴权 + GraphQL/userErrors 错误映射 + `ShopifyAdapter`（`get` + `setPrice`/`setStock` 走 mutation）；装配**二选一**（mock/shopify）；**v0.1.2 误操作防护链路在 dev store 真实读写上端到端复验** | 兑现 v0.1.2 被卡的真实写复验；`ProductStore` 契约首次经真实平台压一遍 |
| **v0.2.2** | Shopify 批量 + cost-based 限流 + 游标分页 | 漏桶退避（query cost / `THROTTLED`）、cursor 分页、按需 bulk operations；只读批动态并发 / 背压 | 消化降级 #22（动态并发度 / 背压）的 Shopify 版 |
| **v0.3.0** | 收口：**契约冻结** + dev store 端到端硬化 | 冻结 `PlatformAdapter` 契约（Shopify 真实形态 + Mock + 设计期异构协议交叉验证为证据）；dev store 端到端硬化 + 适配层回归基线 | 落实原则 5；消化降级 #41 / #42 |

依赖关系：先**在沙箱里接通 Shopify 读写、复验误操作防护**（v0.2.1）→ 再**补 Shopify 真实限流 / 分页 / 批量**（v0.2.2）→ 最后**冻结契约 + 端到端硬化**（v0.3.0）。每版可独立验收。

> **形态紧凑（读写合并）的理由**：在无沙箱、真实写危险时，「读先行 / 写后置」拆分是为了先用零写风险的读摸清平台脏细节。**Shopify dev store 是安全沙箱，这条拆分理由蒸发**——故 v0.2.1 读写合并；原来作为 env-gated 边缘项的「真实写冒烟」在本路线**升格为主验证手段**。

> **明确不在本路线内**：Shopify 生产托管（非产品目标）；真正的多平台同时支持（本路线打透 Shopify dev，冻结契约为多家预留，不实现多家并行路由）；电商运营领域抽象 / 工作流模板 / UI（领域线，接 v0.3.0 冻结契约之后，已与用户拍定）；Playwright Web 自动化兜底；把本 agent 暴露成对外 MCP server。

---

## 2. 各版本开发内容

### v0.2.1 — Shopify dev 适配器（读 + 写一把过）

**目标**：在 Shopify development store 这个安全沙箱里，接通一个真实平台适配器的**读和写**，并让 v0.1.2 攒下、却被卡住的整条真实写误操作防护链路，**第一次在一个真实平台的真实读写上端到端跑通并复验**。

开发内容：
- **Shopify GraphQL 客户端**（新建，`src/platform/shopify/`）：JSON POST 到 `/admin/api/<version>/graphql.json`，`X-Shopify-Access-Token` 头鉴权（仅一个 token，凭证只经环境变量、不入日志 / trace，沿用 NF-3.1）、超时、对可重试错误的退避。
- **Shopify 错误映射**（新建）：GraphQL 的双层错误——顶层 `errors[]`（鉴权 / 语法 / `THROTTLED`）+ mutation 的 **`userErrors[]`**（业务拒绝）——归类为内核五分类（可重试 / 参数 / 鉴权 / 限流 / 未知），对齐 v0.0.2 错误分类范式。
- **`ShopifyAdapter implements ProductStore`**：`get`（商品查询 query）+ `setPrice` / `setStock`（走 GraphQL mutation，如 `productVariantsBulkUpdate` / `inventorySetQuantities`，确切 mutation + 字段冒烟期核实）。沿用 v0.1.2 的写安全语义：绝对设值、成功→executed、业务拒绝（userErrors）→failed、超时 / 网络断→unknown、不重试有副作用的写、`isReversible` 安全拒绝。
- **装配二选一**：`index.ts` 按 `config.platform` 在「mock / shopify」间二选一造 store；`createKernel` 及之后零改动（沿用 v0.1.0 注入边界）。
- **dev store 端到端复验**：v0.1.2 的写防护核心场景（确认门 / 三档强度 / 硬门 / 拒绝累计 / 回滚走确认门 / 三态 / 不可逆拒绝）在 Shopify dev store 真实读写上重跑——这是 v0.1.2 被卡复验的兑现。

退出标准：能用 Shopify dev store 凭证查询到真实商品、并经完整管控链路改价 / 改库存到 dev store；v0.1.2 误操作防护链路在真实读写上全通过；三态 / 不可逆拒绝 / 真实 before/after 留痕在真实平台成立；凭证不泄露；mock / shopify 经装配可切换、内核循环代码不动。

### v0.2.2 — Shopify 批量 + cost-based 限流 + 游标分页

**目标**：让批量能力打到 **Shopify 真实的 cost-based 限流**上。Shopify 不是简单状态码限流，而是 query cost 漏桶（每请求带 cost、桶按速率回填、超支返回 `THROTTLED` + `extensions.cost`）。本版补上这一段，让「把这批 SKU 都改价」在 dev store 稳定跑完。

开发内容：
- **游标分页**：Shopify 用 `pageInfo { hasNextPage, endCursor }` 游标分页（非页码），适配器层支持按游标拉全量（领域级筛选仍属领域层）。
- **cost-based 限流退避**：读 `extensions.cost.throttleStatus`（available / restoreRate）动态调整只读批并发 / 退避；命中 `THROTTLED` 背压而非硬失败。
- **批量写守串行逐个确认**（沿用 v0.0.3，不破写串行）；按需评估 Shopify **bulk operations**（异步批量）是否纳入——若纳入，其异步轮询结果同样落 v0.1.2 三态语义。
- 本版消化降级 #22（动态并发度 / 背压）的 Shopify 版，限流模型为 cost 漏桶，实现独立、经契约对内核透明。

退出标准：批量查询能按游标拉全量；批量写在 cost 限流下稳定跑完、命中 `THROTTLED` 自动退避背压；只读并发按 throttle status 动态调整；内核循环不感知分页 / 限流细节。

### v0.3.0 — 收口：契约冻结 + dev store 端到端硬化

**目标**：把 `PlatformAdapter` 契约从「能装下一家」硬化到「**对异构平台形态成立、无平台渗漏**」后冻结，落实 CLAUDE.md 原则 5。

开发内容：
- **契约冻结**：以 Shopify（GraphQL/token/cost/userErrors）真实实现 + Mock 为活体证据，结合 v0.1.x 设计期对一类 ERP 式 form/MD5/status+code 协议形态的交叉验证（见 git 历史与 `build_vs_reuse_boundary.md`），确认 `ProductStore` 契约的方法集 / 错误分类 / 三态语义 / 可逆性标注 / 幂等语义 / 分页 / 限流接口**对异构形态都成立且无平台渗漏**，再冻结成稳定面。冻结后接下一家平台只实现契约、不动内核与工具。
- **dev store 端到端硬化**：鉴权失效续期、长尾错误码、网络分区下未知态收敛、真实数据边界（缺字段 / 异常值）等，把 Shopify dev 跑稳（消化降级 #41 / #42 的硬化部分）。
- **适配层回归基线**：用 dev store（或录制 / 桩响应）跑全链路读 / 写 / 批量 / 回滚 / 限流，形成可重复的适配层回归基线（呼应 v0.1.0 内核回归基线、消化降级 #42）。

退出标准：`PlatformAdapter` 契约经验证后冻结，接下一家只实现契约即可；有可重复的适配层回归基线；误操作防护链路在 Shopify dev 端到端复验全通过。此时即「平台适配契约可被多平台复用」——具备真实形态的执行层实现、误操作防护在真实沙箱成立、契约够格冻结。

---

## 3. 关键决策

### 3.1 为什么用 Shopify dev 作开发载体

真实开发账号难得 + 写打线上数据 = v0.1.2 真实写复验无法安全进行。Shopify development store 免费、可重置、与生产隔离，是当前可得的**唯一安全真实沙箱**。它解的不是「换个生产平台」，而是「给误操作防护的真实复验、给电商运营特性的迭代，一个能安全反复跑的真实环境」。

### 3.2 为什么读写合并到一版

在无沙箱、真实写危险时拆读写，唯一理由是「真实写危险，先用零写风险的读摸清脏细节」。Shopify dev 是安全沙箱，写操作改坏可重置——拆分理由蒸发。读写合并让 v0.2.1 直接验证「契约对一个 GraphQL 平台是否成立 + 误操作防护在真实写下复验」这个完整命题，更快见到价值。

### 3.3 为什么契约要异构形态验证才能冻结

冻结契约 = 把它定型为稳定面、承诺后续平台零侵入接入。**只跑过一种协议形态时，无法证明契约里没渗进那一家的形状**——冻结是赌。`ProductStore` 在 v0.1.x 设计期已对一类 ERP 式 form 表单 / MD5 签名 / HTTP status + 业务 code 协议做过交叉验证；Shopify 与那一形态在协议 / 鉴权 / 限流 / 错误模型上全不同。契约同时罩住这两种异构形态且无渗漏，才是「契约够格冻结」的诚实证据。

### 3.4 Shopify 协议形态摘要（决定哪些复用、哪些新建）

| 维度 | Shopify dev（v0.2.1 新建） | 复用判定 |
|---|---|---|
| 协议 | GraphQL Admin API（JSON POST，REST 自 2024-10 legacy） | 新建 GraphQL 客户端 |
| 鉴权 | `X-Shopify-Access-Token` 头（单 token） | 鉴权骨架简单——无排序 / 编码 / MD5，仅一个 header |
| 限流 | cost-based 漏桶（query cost + `THROTTLED` + `extensions.cost`） | 新建限流处理（v0.2.2） |
| 错误 | 顶层 `errors[]` + mutation `userErrors[]` | 新建双层错误映射 |
| 幂等 | mutation 基本无请求级幂等键 | 「绝对设值天然幂等于结果」安全属性照样成立 |
| 测试环境 | development store = 免费真沙箱 | ★ 改变整条路线节奏 |

**复用（不变）**：内核全部（loop / gate / policy / confirm / rollback 编排 / trace / session / operationLog）、`ProductStore` 契约、v0.1.2 写安全**概念**（三态 / 超时标 unknown / 绝对设值 / `isReversible` 安全拒绝）、`withRetry` 退避范式、`safeMessage` 脱敏。

---

## 4. Shopify 对接事实摘要（dev store / GraphQL Admin API）

> 来源：Shopify 官方文档（`https://shopify.dev/docs/api/admin`、`https://www.shopify.com/partners/blog/all-in-on-graphql`），整理于 2026-06-25。用途：v0.2.1 客户端 / 鉴权 / 错误映射、v0.2.2 限流 / 分页直接对账的事实基线。**这是适配器实现层的对接细节，不进内核 / 工具契约。**

### 4.1 API 形态

- **GraphQL 为主、REST 已 legacy**：Shopify 2024-10-01 宣布全面转向 GraphQL；自 2025-04-01 起新公开应用强制只用 GraphQL，REST Admin API 标记为 legacy。**本项目按 GraphQL Admin API 落地**（api_version 形如 `2026-04`）。
- **端点**：`POST https://<shop>.myshopify.com/admin/api/<version>/graphql.json`，Content-Type `application/json`，body 为 `{ query, variables }`。

### 4.2 鉴权

- **`X-Shopify-Access-Token` 头**携带 access token（custom app 在 Shopify admin 内生成，或经 OAuth）。仅一个 header——无排序 / 编码 / 签名。
- **凭证只经环境变量**（沿用 NF-3.1）：token 绝不入日志 / trace / UI / 错误提示。
- **scopes**：app 安装时申请最小权限（如 `read_products` / `write_products` / `write_inventory`），按改价 / 改库存所需申请。

### 4.3 限流（cost-based）

- **query cost 漏桶**：每个请求按字段计算 cost；响应 `extensions.cost` 含 `requestedQueryCost` / `actualQueryCost` / `throttleStatus { maximumAvailable, currentlyAvailable, restoreRate }`。
- **超支 → `THROTTLED`**（顶层 errors）：据 `throttleStatus` 退避后重试。这是 v0.2.2 的真实限流模型。

### 4.4 错误结构（双层）

- **顶层 `errors[]`**：鉴权失败、查询语法错误、`THROTTLED` 限流——HTTP 可能仍 200，错误在 body。
- **mutation `userErrors[]`**：业务校验拒绝（如价格非法、variant 不存在）——mutation 成功返回但 `userErrors` 非空 = 业务拒绝（→ v0.1.2 failed 态）。
- **对适配器的含义**：写结果三态判定须同时看「HTTP / 顶层 errors」（超时 / 限流 / 鉴权）和「userErrors」（业务拒绝）；超时 / 网络断仍→unknown（不重试有副作用写）。

### 4.5 development store（沙箱）

- **免费、可重置、与生产隔离**：真实 GraphQL API + 真实商品 / 库存，但不碰真经营数据；改坏可重置。
- **对路线的含义**：真实读写都安全 → 读写合并（v0.2.1）；「真实写冒烟」升格为主验证手段；误操作防护可在真实平台反复复验。

> 上表为文档级事实基线，未经真实 dev store 凭证逐条验证字段 / mutation 名 / cost 数值。v0.2.1 / v0.2.2 实现期须用 dev store 凭证核实：改价 / 改库存的确切 mutation + 字段、inventory 的 location / quantity 语义、cost throttle 实际数值、各错误形态的可重试性。

---

## 5. 与边界文档不变量的对应（自检）

| 边界不变量 | 本路线如何守住 |
|---|---|
| 循环 / 契约 / 管控自研，不引重框架 | 全程不动内核循环 / 工具契约 / 管控，只在 `ShopifyAdapter` 实现内接 GraphQL；客户端复用内置 fetch，不引 Shopify SDK 重档 / GraphQL 客户端框架 |
| 写通路唯一、误操作防护不可绕过 | 写仍是第一方进程内工具，经确认节点后才发 GraphQL mutation；MCP / CLI 不进写通路 |
| 平台适配层「抽象自研、实现复用」 | `ProductStore` 契约自研，Shopify GraphQL 调用复用；真实实现经契约接入零侵入循环——并以此证明契约够格冻结 |
| 模型接入复用、单厂商单通道直贴 | 本路线不碰 LLM 接入，沿用定档不动 |
| 单平台打透再扩展 | dev 沙箱打透 Shopify 读写，冻结契约（v0.3.0），多家留待契约冻结后实现 |

---

## 6. 节奏与可调整说明

- **粒度可调**：若 v0.2.1 接通后发现 cost 限流 / 分页在沙箱里就绕不开，可把 v0.2.2 部分内容并入 v0.2.1；若想更快冻结，可在 v0.2.2 后即评估契约是否已够稳。
- **每版独立可发布**：均为执行层增量，经装配可随时切回 mock，不阻塞内核与领域线。
- **领域线在 v0.3.0 之后**（已与用户拍定）：电商运营领域抽象 / 工作流模板 / UI 接本路线 v0.3.0 冻结的平台适配契约，本路线不做领域特性。

> 各版进入实现前，按既有范式产出对应的「需求规格」(`doc/specs/version_specs/`) 与「实现计划」(`doc/arch&plan/`)，本路线只定方向与边界。

---

<!--END-->
