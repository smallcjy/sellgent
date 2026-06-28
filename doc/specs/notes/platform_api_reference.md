# 平台 API 信息知识库

> 状态：活文档（接新平台 / 升级 API 版本时更新）
> 最后更新：2026-06-25
> 用途：各平台对接的 API 版本 / 文档入口 / 端点 / 鉴权形态的**单一事实来源**。适配器实现（`src/platform/<platform>/`）、需求规格、实现计划直接引用此表，避免版本 / URL 散落各处。
> 边界声明：这是**适配器实现层**的对接细节，**不进内核 / 工具契约**（呼应 `build_vs_reuse_boundary.md`：循环 + 契约 + 管控自研，平台对接是外围实现）。凭证（token / Secret）只经环境变量注入，**绝不写入本文档或任何日志 / trace / 错误**（NF-3.1）。

---

## 速查表

| 平台 | API 版本 | 文档入口 URL | 协议 / 形态 | 鉴权 | 适配器目录 | 状态 |
|---|---|---|---|---|---|---|
| **Shopify**（dev / Admin API） | **2026 版**（`2026-04`，latest 稳定版） | https://shopify.dev/docs/apps | GraphQL Admin API（JSON POST） | `X-Shopify-Access-Token` 头（单 token） | `src/platform/shopify/` | v0.2.1 接入中 |
| **万里牛**（杭州海鼎 hupun，速卖通借道 ERP） | 开放平台当前版（无显式版本号，按接口 path 区分） | https://open.hupun.com/api-doc/ | HTTPS + form-urlencoded POST | 系统参数 `_app`/`_t`/`_s` + MD5 `_sign` 签名 | `src/platform/hupun/`（生产暂停态） | v0.1.1/v0.1.2 已落地 |
| **Mock**（内存执行层） | — | — | 进程内 | — | `src/mock/` | v0.0.1 起 |

---

## 1. Shopify（Admin API）

- **API 版本**：**2026 版**，具体取 `2026-04`（latest 稳定版别名指向它）。版本经 Config（`SHOPIFY_API_VERSION`，默认 `2026-04`）注入可调；确切稳定版在 v0.2.1 冒烟期用真实 dev store 凭证确认后固化。
- **文档入口**：https://shopify.dev/docs/apps
- **相关文档**：
  - Admin API 参考：https://shopify.dev/docs/api/admin
  - GraphQL Admin API：https://shopify.dev/docs/api/admin-graphql
- **协议 / 形态**：GraphQL Admin API（JSON POST）。Shopify 2024-10-01 宣布全面转向 GraphQL；自 2025-04-01 起新公开应用强制只用 GraphQL，REST Admin API 标记为 legacy。**本项目按 GraphQL Admin API 落地**。
- **端点**：`POST https://<shop>.myshopify.com/admin/api/<version>/graphql.json`，Content-Type `application/json`，body 为 `{ query, variables }`。
- **鉴权**：`X-Shopify-Access-Token` 请求头携带单一 admin token；token 只经环境变量（`SHOPIFY_ACCESS_TOKEN`）注入、只在组请求头时引用，**绝不进 body / 返回值 / 日志 / trace / 错误**（NF-3.1）。
- **错误模型**：双层 —— 顶层 `errors[]`（鉴权 / 语法 / `THROTTLED` 限流，HTTP 可能仍 200）+ mutation `userErrors[]`（业务拒绝）。两层分别分类（见 `src/platform/shopify/errors.ts`）。
- **限流**：cost-based（GraphQL query cost 漏桶），`THROTTLED` 顶层错误。读可退避；写命中一律 failed 不重试（at-most-once）。读 cost 漏桶退避留 v0.2.2。
- **改价 / 改库存 mutation**（初值，v0.2.1 冒烟期核实后固化）：
  - 改价：`productVariantsBulkUpdate`（price 为 Money decimal 字符串）。
  - 改库存：`inventorySetQuantities`（绝对设值，绑 `inventoryItem` + `location`；2026-04 起可能需 `@idempotent` 指令）。
- **来源**：Shopify 官方文档（https://shopify.dev/docs/apps 、https://shopify.dev/docs/api/admin），整理于 2026-06-25。详细字段事实基线见 `shopify_dev_roadmap_to_v0.3.0.md` §4。

> ⚠️ mutation 确切字段 / 价格单位 / 币种 / 库存 location 语义 / api 稳定版 / `@idempotent` 是否必填，须用真实 dev store 凭证冒烟核实后固化（v0.2.1 §10-4）。

## 2. 万里牛（杭州海鼎 hupun）

- **API 版本**：开放平台当前版（无显式全局版本号，按接口 path 区分；本项目按文档现行接口对接）。
- **文档入口**：https://open.hupun.com/api-doc/
- **相关文档**：接口调用规范 https://open.hupun.com/guide/api-spec
- **协议 / 形态**：全部接口走 HTTPS + `POST`，Content-Type `application/x-www-form-urlencoded`（FormData 只支持 String 值；集合 / 对象型参数须序列化为 JSON 字符串再作单个 Form 字段传）。
- **接入网关 base URL**：`https://open-api.hupun.com/api`，接口 path 形如 `/erp/base/distr/com/page/get`（文档侧 path 标 `/base/distr/com/page/get`，实际请求带 `/erp` 前缀，以官方示例 `endPoint + path` 为准）。
- **鉴权**：每请求除业务参数外携带四个系统参数 `_app`（AppKey）/ `_t`（时间戳**秒数**，服务端允许 ±5 分钟偏差）/ `_s`（授权码，无特殊需要传空串）/ `_sign`（签名）。
- **签名算法（`_sign`）**：除 `_sign` 外全部参数（系统 + 业务）名按 ASCII 升序 → 值 URL 编码 → 拼 `k=v&...` → 首尾各夹一次 Secret → `node:crypto` MD5 → 大写。实现见 `src/platform/hupun/sign.ts`。
- **凭证**：AppKey / Secret 只经环境变量（`ERP_*`）注入；Secret 与签名中间串**绝不日志化 / 进错误对象 / 进请求 URL 可见处**（NF-3.1，最易泄露点）。
- **来源**：万里牛开放平台官方文档（https://open.hupun.com/api-doc/ 、https://open.hupun.com/guide/api-spec），整理于 2026-06-22。详细字段 / 错误码事实基线见 `platform_adapter_roadmap_to_v0.2.0.md` §6。

## 3. Mock（内存执行层）

- 无外部 API；进程内 `src/mock/mockProductStore.ts` 实现 `ProductStore` 契约，用于无凭证开发 / 测试 / 安全回退（任何平台凭证缺失时装配回退 Mock）。

---

## 维护约定

- **新增平台**：在速查表 + 独立小节补「API 版本 / 文档入口 URL / 协议形态 / 鉴权 / 端点 / 错误模型 / 来源（含整理日期）」；适配器落在 `src/platform/<platform>/`。
- **升级 API 版本**：更新对应平台的「API 版本」与整理日期，并在适配器 Config 默认值同步。
- **凭证**：本文档只记**形态**（用哪种鉴权、哪个环境变量名），**绝不记任何真实 token / Secret / AppKey 值**。
