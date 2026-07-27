# 平台 API 信息知识库

> 状态：活文档（接新平台 / 升级 API 版本时更新）
> 最后更新：2026-07-20（v0.5.1 补商品创建 `productSet` 协议事实）
> 用途：各平台对接的 API 版本 / 文档入口 / 端点 / 鉴权形态的**单一事实来源**。适配器实现（`src/platform/<platform>/`）、需求规格、实现计划直接引用此表，避免版本 / URL 散落各处。
> 边界声明：这是**适配器实现层**的对接细节，**不进内核 / 工具契约**（呼应 `build_vs_reuse_boundary.md`：循环 + 契约 + 管控自研，平台对接是外围实现）。凭证（token / Secret）只经环境变量注入，**绝不写入本文档或任何日志 / trace / 错误**（NF-3.1）。

---

## 速查表

| 平台 | API 版本 | 文档入口 URL | 协议 / 形态 | 鉴权 | 适配器目录 | 状态 |
|---|---|---|---|---|---|---|
| **Shopify**（dev / Admin API） | **2026 版**（`2026-04`，latest 稳定版） | https://shopify.dev/docs/apps | GraphQL Admin API（JSON POST） | `X-Shopify-Access-Token` 头（单 token） | `src/platform/shopify/` | v0.2.1 接入中 |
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
  - **`extensions.cost` 响应体形状（2026-04 官方文档核实，2026-06-25）**：每次响应（非错误时）带回 `extensions.cost = { requestedQueryCost, actualQueryCost, throttleStatus }`；`throttleStatus = { maximumAvailable, currentlyAvailable, restoreRate }`，漏桶语义——`maximumAvailable`=桶容量、`currentlyAvailable`=当前余量、`restoreRate`=**每秒**回填点数。单次 query cost 上限 1000 点。来源：https://shopify.dev/docs/api/usage/rate-limits（示例 JSON：`maximumAvailable:1000, currentlyAvailable:954, restoreRate:50`）。
- **读列表分页（2026-04 官方文档核实，2026-06-25）**：`products` 等连接同时暴露 `nodes: [T!]!` 与 `edges{node}`（`nodes` 简写合法）；标准游标参数 `first`/`after`/`last`/`before`；`pageInfo` 含 `hasNextPage: Boolean!` / `hasPreviousPage: Boolean!` / `startCursor: String` / `endCursor: String`。游标分页（非页码）：`hasNextPage` 为真则取 `endCursor` 续拉。来源：https://shopify.dev/docs/api/admin-graphql/latest/queries/products 、.../objects/PageInfo。
- **改价 / 改库存 mutation**（初值，v0.2.1 冒烟期核实后固化；**改库存字段已于 2026-07-05 用真实 dev store 网络调用 + introspection 重新核对，见下方 v0.3.x 修复记录**）：
  - 改价：`productVariantsBulkUpdate`（price 为 Money decimal 字符串）。
  - 改库存：`inventorySetQuantities`（绝对设值，绑 `inventoryItem` + `location` + 强制 `changeFromQuantity` + `@idempotent` 指令，细节见下）。
- **来源**：Shopify 官方文档（https://shopify.dev/docs/apps 、https://shopify.dev/docs/api/admin），整理于 2026-06-25。详细字段事实基线见 `shopify_dev_roadmap_to_v0.3.0.md` §4。
- **商品域多维度字段（variant / SKU / location，2026-04 官方文档核实，2026-06-30，v0.3.1 §1.1）**：
  - `ProductVariant`：`id: ID!`（GID `gid://shopify/ProductVariant/<n>`）、`sku: String`（nullable，case-sensitive）、`price: Money!`（decimal 字符串）、`inventoryItem: InventoryItem!`。`Product.variants` 是标准游标分页连接（`first`/`after`/`last`/`before`）。来源：https://shopify.dev/docs/api/admin-graphql/latest/objects/ProductVariant 。
  - `InventoryItem.inventoryLevels: InventoryLevelConnection!`（"quantities for each location"）——多 location 经此连接，标准游标分页 + `includeInactive`（默认 false）。每 level 带 `location`（`gid://shopify/Location/<n>`）+ `quantities(names:[...])`。来源：https://shopify.dev/docs/api/admin-graphql/latest/queries/inventoryItem 。
  - `quantities` 有效名：`available` / `committed` / `incoming` / `on_hand` / `reserved`（`available`=扣除 committed/reserved 后可售、`on_hand`=物理在手）。本项目读 / 写用 `available`。
  - ⚠️ **文档描述与本 store 真实 schema 不一致，已用真实 dev store 网络调用 + GraphQL introspection 核对纠正（2026-07-05）**：早前 §「留冒烟」标注的 `@idempotent` 必填性，在实际用真实凭证跑通冒烟后确认——**果然强制**，且额外暴露了另一处文档描述有误的字段。以下是真实核对后的确定事实，**取代**上一版基于第三方文档摘要的描述：
    - **`InventorySetQuantitiesInput` 真实字段（本 store，2026-04 API version，introspection 核实）**：仅 `{ name: String!, reason: String!, referenceDocumentUri: String, quantities: [InventoryQuantityInput!]! }` 四个字段。**没有 `ignoreCompareQuantity` 字段**——某些第三方文档/摘要描述的该字段在本 store 真实 schema 上不存在（发起该字段的请求会被拒绝：`extensions.code: INVALID_VARIABLE`，`"Field is not defined on InventorySetQuantitiesInput"`）。不要依赖它作为跳过 CAS 比较的手段。
    - **`InventoryQuantityInput` 真实字段（introspection 核实）**：`{ inventoryItemId: ID!, locationId: ID!, quantity: Int!, changeFromQuantity: Int }`（`changeFromQuantity` 类型上标 nullable，但**实测运行时必填**——缺失时被拒绝：`extensions.code: INVALID_FIELD_ARGUMENTS`，`"InventoryQuantityInput must include the following argument: changeFromQuantity."`）。语义是 CAS（compare-and-swap）：必须传入该 location 当前的真实 `available` 值，Shopify 会校验它与persisted 值是否匹配，不匹配则业务拒绝（`userErrors`：`"The changeFromQuantity argument no longer matches the persisted quantity."`）——**必须现查现填**，不能猜测或缓存旧值。
    - **`@idempotent(key: $idempotencyKey)` 指令确认强制**：挂在字段选择上（`inventorySetQuantities(input: $input) @idempotent(key: $idempotencyKey) { ... }`），`$idempotencyKey: String!` 为独立顶层 GraphQL 变量（不在 `input` 对象内）。缺失指令 → `extensions.code: BAD_REQUEST`，`"The @idempotent directive is required for this mutation but was not provided."`。本项目每次写调用用 `randomUUID()` 现生成一个新 key（不复用，因每次调用是独立写意图）。
    - **无操作写（目标值=当前值）的成功响应形状**：`{ data: { inventorySetQuantities: { inventoryAdjustmentGroup: null, userErrors: [] } } }`——`inventoryAdjustmentGroup` 为 `null`（不是对象）。分类器 `hasExpectedField`（`src/platform/shopify/errors.ts`）据此改为：只要 payload 带 `userErrors` 键（哪怕空数组）即判 `executed`，不再要求非 `userErrors` 的字段非空。真有库存变化时 `inventoryAdjustmentGroup` 才非空，形如 `{ id, reason, changes: [{ name, delta, quantityAfterChange }] }`（`quantityAfterChange` 实测恒为 `null`，未深究原因，不依赖它）。
    - **核实方式**：真实凭证对 dev store 测试商品发起 `setStock` 全链路调用（经 `src/platform/shopify/adapter.ts` 的 `ShopifyAdapter.setStock`，非裸 diagnostic 脚本）+ 两次 introspection query（`__type(name:"InventorySetQuantitiesInput")` / `__type(name:"InventoryQuantityInput")`），2026-07-05。已固化进 `smoke.test.ts` 的改库存写冒烟（+1 → 回读确认 → 还原）。
    - 单 product 真实 variant 数 / 单 item 真实 location 数与是否需分页拉全、`on_hand` 在特定 store 的精确语义：仍留待更大规模真实数据验证，非本次修复范围。

> ⚠️ 以下须用真实 dev store 凭证冒烟核实后固化（v0.2.1 §10-4 / v0.2.2 §10-2）：mutation 确切字段 / 价格单位 / 币种 / 库存 location 语义 / api 稳定版 / `@idempotent` 是否必填；`THROTTLED` 顶层错误体的**精确 JSON**（官方文档未给示例，仅文档化了 `extensions.cost` 形状）；page size 真实上限与 cost 实际数值。**已动笔期核实、无需冒烟的协议形态事实**：连接 `nodes`/`edges`/`pageInfo` 字段、`extensions.cost`/`throttleStatus` 字段名与单位（见上，2026-06-25 经 `api-doc-browser` 对 2026-04 官方文档核对）。

- **商品创建域字段（`productSet` 创建原语，2026-04 官方文档核实，2026-07-20，v0.5.1 §1.1，经 `api-doc-browser`）**：
  - **创建 mutation 选型**：`productSet(input: ProductSetInput!, synchronous: Boolean = true): ProductSetPayload`——一步声明式建出完整商品（title / options / variants / price / inventory / media），`synchronous:true` 同步返回 `product`（超时官方建议转 async，本项目不做 async，超时→unknown）。**不用 `productCreate`**：它只建单个默认 variant（`price:"0.00"`、inventory 另管），variant / 价 / 库存要 `productVariantsBulkCreate` 分步，会把创造三态判定切成多段（一步成一步败无法归一）。来源：`/mutations/productSet`、`/mutations/productCreate`。
  - **返回 payload**：`ProductSetPayload{ product: Product, productSetOperation (async 模式返回), userErrors: [ProductSetUserError!]! }`；`ProductSetUserError{ code, field, message }`（有 `code`，异于 `fulfillmentCreate` 的 `UserError` 无 code）。三态分类：`userErrors` 非空 / 顶层 `errors`→failed；`product` 有 id + userErrors 空→executed；复用既有 `classifyShopifyWrite` 双层错误分类。来源：`/mutations/productSet`。
  - **`ProductSetInput` 形状**：`title, descriptionHtml, handle, productType, vendor, status, tags[], productOptions[{name,position,values[{name|id}]}], variants[ProductVariantSetInput], files[{originalSource,alt,filename,contentType}]`。列表字段（variants / metafields 等）是 reconcile 语义（按 input 增 / 改 / 删）。来源：`/input-objects/ProductSetInput`。
  - **`ProductVariantSetInput` 形状**：`optionValues, price, compareAtPrice, position, id, sku（顶层）, inventoryQuantities[{locationId, name, quantity}], inventoryItem: InventoryItemInput, file`。`inventoryQuantities.name` 用 `available`（沿用 v0.3.x 库存语义）。来源：`/input-objects/ProductVariantSetInput`。
  - ⚠️ **`optionValues` 的非空性是硬闸门（2026-07-21 真实 schema 复核纠正 v0.5.1 疏漏，v0.5.3 修 bug）**：`ProductVariantSetInput.optionValues: [VariantOptionValueInput!]!`——**外层也非空，即每个 variant 必带、且非空**。v0.5.1/v0.5.2 只在 `>1 variant` 时生成 `optionValues`，**单 variant 漏发** → 平台在 GraphQL 变量类型强制转换阶段直接抛 `INVALID_VARIABLE`（早于任何业务校验 / userErrors，故错误体里没有可读的 field 提示，只有笼统的 "Invalid GraphQL request"）。这正是"v0.5.1 单 variant create 已验证"实为**只过 mock、从未真跑通 Shopify**的根因（当时没有 create 冒烟）。修复：无自定义选项时退回 Shopify 隐式默认单选项 **`Title` = `Default Title`**（`productOptions` 声明它、每个 variant 的 `optionValues` 引用它，两处同一常量保持一致，否则报"引用了未声明的选项值"）。落点 `src/platform/shopify/gid.ts` `DEFAULT_OPTION_NAME`/`DEFAULT_OPTION_VALUE`。
  - **`ProductSetInventoryInput` 形状（inventoryQuantities 元素，2026-07-21 复核）**：`{ locationId: ID!, name: String!, quantity: Int! }` 三字段**均非空**；`name` 取值限 `available` / `on_hand`（本项目用 `available`）。`locationId` 是真实 location GID——**创建场景 LLM 无从得知**（曾杜撰 `"MAIN"` → `INVALID_VARIABLE`），由适配器 `resolveDefaultLocationId`（`locations` query 择优 isPrimary→isActive→首个）确定性解析后填入（原则 2：平台 GID 不让 LLM 杜撰）。来源：`/input-objects/ProductSetInventoryInput`。
  - **`VariantOptionValueInput` 形状（2026-07-21 复核）**：`{ id, name, optionId, optionName, linkedMetafieldValue }` 五字段均可选；本项目用 `optionName`（选项名，如 `Title` / `Color`）+ `name`（该选项的取值，如 `Default Title` / `Red`）两字段。⚠️ 注意 Shopify 的 `name` 指"取值"而非"选项名"，领域侧 `optionName`/`value` → 平台 `optionName`/`name` 的翻译层做归一避免混淆。来源：`/input-objects/VariantOptionValueInput`。
  - **`InventoryItemInput`（重量 / 海关落点）**：`sku, tracked, cost: Decimal, measurement: InventoryItemMeasurementInput, harmonizedSystemCode: String（HS 码，6–13 位）, countryCodeOfOrigin: CountryCode（ISO 3166-1 alpha-2）, provinceCodeOfOrigin: String（ISO 3166-2）, requiresShipping: Boolean`。**本项目海关字段（`harmonizedSystemCode` / `countryCodeOfOrigin`）只透传存储、不做归类判断 / 校验 / 计算**（守 #56 跨境算侧纪律）。来源：`/input-objects/InventoryItemInput`。
  - **重量形态**：`InventoryItemMeasurementInput{ weight: WeightInput, shippingPackageId: ID }`；`WeightInput{ unit: WeightUnit!, value: Float! }`（两字段均非空）；`WeightUnit` 枚举四值 `GRAMS` / `KILOGRAMS` / `OUNCES` / `POUNDS`。本项目领域 `weightKg`（kg）→ 适配器固定填 `{unit: KILOGRAMS, value: weightKg}`（单位由确定性代码固定，LLM 不碰）。来源：`/input-objects/InventoryItemMeasurementInput`、`/input-objects/WeightInput`、`/enums/WeightUnit`。
  - **发布状态**：`productSet` 默认建 `status: DRAFT`（未发布）；发布需独立 `publishablePublish` 调用。故 create 语义 = 建出 draft 实体，**非"发布即上线"**（反向强化"创造默认不可回滚 ≠ 已上线"）。本项目本版不做发布（`publishablePublish` 留 v0.5.4）。来源：`productCreate` / `productSet` 文档说明「products are created unpublished by default」。
  - **访问 scope**：`write_products`（既有卖家店 Admin token 已具备写权限，v0.5.1 不引新凭证类型）。
  - **来源汇总**：Shopify 官方文档 https://shopify.dev/docs/api/admin-graphql（`/mutations/productSet`、`/input-objects/ProductSetInput`、`/input-objects/ProductVariantSetInput`、`/input-objects/InventoryItemInput`、`/input-objects/InventoryItemMeasurementInput`、`/input-objects/WeightInput`、`/enums/WeightUnit`），整理于 2026-07-20，经 `api-doc-browser` 对 2026-04 API 版本逐条核对。详见 `doc/arch&plan/v0.5.1_implementation_plan.md` §1.1。
  - ⚠️ **留冒烟（运行时 / 数值 / 文档无示例）**：单次 `productSet` 真实响应时延（决定写超时阈值）；dev store `write_products` 对多 variant 一步建的真实上限；`productSet` 业务拒绝错误体的**精确 JSON**（标题违规 / 类目非法的 `code` 取值）；同步模式超时的真实触发点；`productSet` 是否支持 / 需要 `@idempotent` 指令（若支持则每次 `randomUUID()` 现生成，同 `setStock`；若不支持则靠"超时不重发"纪律兜底）。**冒烟状态（2026-07-21）**：`smoke.test.ts` 有 env-gated create 冒烟（`SHOPIFY_SMOKE_CREATE=1`），但直到 v0.5.3 才补上——v0.5.1/v0.5.2 期间**从未真跑过**，这是 `optionValues` 非空漏发潜伏到线上才暴露的直接原因。凡新增 / 变更平台写字段，冒烟必须真跑一次才算"已验证"，mock 全绿≠接口可落地。

- **店铺 location 列表 query（2026-04 官方文档核实，2026-07-21，v0.5.3 §创建阻塞 bug 修，经 `api-doc-browser`）**：
  - **`locations` query 形状**：`locations(first/after/last/before, includeInactive=false, includeLegacy=false, query, sortKey=NAME, reverse=false): LocationConnection!`，暴露 `nodes { id name isActive isPrimary }` / `edges` / `pageInfo`。来源：`/queries/locations`。
  - **`Location` 对象**：`id: ID!`（GID `gid://shopify/Location/<n>`，**数字**末段——非 `MAIN`/`DEFAULT` 之类别名）、`name: String!`、`isActive: Boolean!`、`isPrimary: Boolean!`（**标注 deprecated 但 2026-04 仍存在**，是直连识别默认 location 的唯一信号）、`fulfillsOnlineOrders: Boolean!` 等。来源：`/objects/Location`。
  - ⚠️ **`Shop` 对象在 2026-04 版本没有 `primaryLocation` 字段**（已用 `api-doc-browser` 核对 `/objects/Shop`，只有 `primaryDomain` / deprecated `locations` 连接，无单一默认 location 直连字段）——故解析默认 location 只能走顶层 `locations` query + 择优 `isPrimary`（`extractDefaultLocationId`）。
  - **为什么需要这条**：`create` 给 variant 预设库存时，Shopify `inventoryQuantities[].locationId` 须是真实 location GID。此 id 是平台符号，**LLM 无从得知、绝不能杜撰**（曾杜撰 `gid://shopify/Location/MAIN` → 平台 `INVALID_VARIABLE` 整体拒绝）。故适配器在 create 需库存时先 query `locations` 确定性解析真实默认 location 填入（原则 2「大脑不做手」）。工具入参不再暴露 `locationId`，只暴露 `initialQuantity`。
  - **访问 scope**：`read_locations`（读店铺 location 列表）。若既有 token 缺此 scope → 解析失败抛明确错「Could not resolve a store location…」（不猜 location 硬发写，NF-2.4）。
  - ⚠️ **留冒烟（运行时 / 数值）**：dev store 真实 location 数 / `isPrimary` 在该店的真实取值 / `read_locations` scope 是否已在既有 token；`locations` query 真实 cost。已在 `smoke.test.ts` 覆盖点：create 需库存路径会先跑 `locations` 解析（`SHOPIFY_SMOKE_CREATE=1` 时端到端核实）。

- **订单 / 履约域字段（2026-04 官方文档核实，2026-06-30，v0.3.2 §1.1，经 `api-doc-browser`）**：
  - **`orders` query 分页 / 筛选 / 排序**：`orders(first/after/last/before, query, sortKey, reverse)`；`sortKey: OrderSortKeys`（默认 `PROCESSED_AT`，含 `CREATED_AT`/`UPDATED_AT` 等 14 值）；分页沿用既有 `paginateAll`（游标式）。来源：`/objects/Order`、`/enums/OrderSortKeys`。
  - **`Order` 核心字段**：`id: ID!`（GID `gid://shopify/Order/<n>`）、`name: String!`（人类可读单号如 `#1001`，**无 `number` 标量**，用 `name`）、`createdAt: DateTime!`、`displayFulfillmentStatus: OrderDisplayFulfillmentStatus!`、`lineItems: LineItemConnection!`、`totalPriceSet: MoneyBag!`、`cancelledAt: DateTime`（可空）、`fulfillmentOrders: FulfillmentOrderConnection!`。来源：`/objects/Order`。
  - **`OrderDisplayFulfillmentStatus` 枚举（10 值）**：活跃态 `UNFULFILLED`/`FULFILLED`/`PARTIALLY_FULFILLED`/`IN_PROGRESS`/`ON_HOLD`/`SCHEDULED`/`REQUEST_DECLINED` + 废弃态 `OPEN`/`PENDING_FULFILLMENT`/`RESTOCKED`。项目内映射到 5 值抽象 enum：`UNFULFILLED→unfulfilled`/`FULFILLED→fulfilled`/`PARTIALLY_FULFILLED→partial`/`ON_HOLD→on_hold`、`cancelledAt!=null→cancelled`，其余（含废弃值）兜底 `unfulfilled`。来源：`/enums/OrderDisplayFulfillmentStatus`。
  - **`query` 筛选 `fulfillment_status:` 取值（小写 token，异于上面 UPPERCASE 枚举常量）**：`unshipped`/`shipped`/`fulfilled`/`partial`/`unfulfilled`/`on_hold`/`scheduled`/`request_declined`；配合 `created_at:>=...` 时间过滤。项目内状态 / 时间筛选下推到 `query` 串（UPPERCASE 读 `displayFulfillmentStatus`、lowercase token 写筛选串，两者不可混用）。来源：`/objects/Order` 筛选文档。
  - **`FulfillmentOrder` vs `Fulfillment` 的区分**：`FulfillmentOrder` = 计划中的履约工作（按 location 分组，**不可手工创建**，Shopify 自动生成，经 `Order.fulfillmentOrders` 取）；`Fulfillment` = 已执行的发货记录。`FulfillmentOrder{ id: ID!, status: FulfillmentOrderStatus! (7 值：OPEN/IN_PROGRESS/.../CANCELLED), lineItems }`。来源：`/objects/FulfillmentOrder`。
  - **履约创建 mutation**：**`fulfillmentCreate(fulfillment: FulfillmentInput!, message: String)`**——`fulfillmentCreateV2` **已废弃**（官方文档标注 "Use fulfillmentCreate instead"），本项目不用 V2。返回 `{ fulfillment: Fulfillment, userErrors: [UserError!]! }`（`UserError{field,message}`，**无 code 字段**，业务拒绝走 `errors.ts` 统一分类）。来源：`/mutations/fulfillmentCreate`。
  - **`FulfillmentInput` 形状**：`{ lineItemsByFulfillmentOrder: [FulfillmentOrderLineItemsInput!]!, notifyCustomer: Boolean=false, trackingInfo, originAddress }`；`FulfillmentOrderLineItemsInput{ fulfillmentOrderId: ID!, fulfillmentOrderLineItems: [..]? }`（省略行项字段 = 整单履约）。本项目本版只做整单履约（行项级拆单留降级），`notifyCustomer` 缺省 `false`。来源：`/input-objects/FulfillmentInput`。
  - **订单备注 mutation**：`orderUpdate(input: OrderInput!)`；`OrderInput{ id, note }`；返回 `{order, userErrors:[{field,message}]}`。来源：`/mutations/orderUpdate`。
  - **`Money` 形态（订单侧）**：`Order.totalPriceSet: MoneyBag{ shopMoney, presentmentMoney }`，各为 `MoneyV2{amount: Decimal, currencyCode: CurrencyCode}`——与 v0.2.1 商品价格同一 `MoneyV2` 形态，本项目取 `shopMoney` 只读透出。
  - **履约不可逆性**：发货（`fulfillmentCreate` 成功）后**不能 "un-ship"**；官方文档标注的逆向操作是 `fulfillmentCancel(id)`——这是一次**独立的补偿写**（会为已取消项**新建**一个 fulfillment order 以便重发），**不是**对原写的还原（无 undo 语义）。本项目 `isReversible?(履约条目)` 恒返回 `false`，回滚侧绝不调 `fulfillmentCancel` 冒充「逆向发货」。来源：`/mutations/fulfillmentCancel`。
  - **来源汇总**：Shopify 官方文档 https://shopify.dev/docs/api/admin-graphql（`/objects/Order`、`/objects/FulfillmentOrder`、`/enums/OrderDisplayFulfillmentStatus`、`/enums/OrderSortKeys`、`/mutations/fulfillmentCreate`、`/mutations/fulfillmentCancel`、`/mutations/orderUpdate`、`/input-objects/FulfillmentInput`），整理于 2026-06-30，经 `api-doc-browser` 对 2026-04 API 版本逐条核对。详见 `doc/arch&plan/v0.3.2_implementation_plan.md` §1.1。
  - ⚠️ **留冒烟（运行时事实，文档无法确定结论）**：访问 scope 精确行为——`read_orders`（默认仅近 60 天内订单，超出窗口需 `read_all_orders`）与 `write_merchant_managed_fulfillment_orders`（履约写权限）在真实 dev store 的实际生效范围；订单含受保护客户数据，非 dev store 需 app 审批（dev store 沙箱豁免，但该豁免的精确边界留运行时验证）；`fulfillmentCreate` 在 dev store custom app 下同步单写的真实响应时延 / 不可逆边界的实际行为。这些不是「协议形态」而是「运行时 / 权限配置」事实，已在 `smoke.test.ts` 中做 env-gated 真实验证（`SHOPIFY_SMOKE_ORDER` + 可选 `SMOKE_ALLOW_FULFILLMENT=1`），不属于本节动笔期可核实范围。来源：`/usage/access-scopes`。

## 2. Mock（内存执行层）

- 无外部 API；进程内 `src/mock/mockProductStore.ts` 实现 `ProductStore` 契约，用于无凭证开发 / 测试 / 安全回退（任何平台凭证缺失时装配回退 Mock）。

---

## 维护约定

- **新增平台**：在速查表 + 独立小节补「API 版本 / 文档入口 URL / 协议形态 / 鉴权 / 端点 / 错误模型 / 来源（含整理日期）」；适配器落在 `src/platform/<platform>/`。
- **升级 API 版本**：更新对应平台的「API 版本」与整理日期，并在适配器 Config 默认值同步。
- **凭证**：本文档只记**形态**（用哪种鉴权、哪个环境变量名），**绝不记任何真实 token / Secret / AppKey 值**。
