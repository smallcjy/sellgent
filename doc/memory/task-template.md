# 任务模板技术文档

## 概述

任务模板（Task Templates）是第四期记忆系统，在路线记忆（第三期）基础上增加**字段映射**和**已知坑**两个维度。路线记忆回答"怎么走到目标"，任务模板在此之上回答"用户数据怎么填到平台字段"。

**关键设计决策**：
- 模板是 **markdown 文件**，不是 JSONL 条目 → 人类可编辑性优先
- **人机协作平台**：LLM 生成初稿，用户编辑定稿
- **自然语言组织**：无选择器、无代码、无 JSON schema → 非技术人员可读
- **规则不存值**：`× 1.15` 是规则，`= 299` 是值，模板只记规则
- **按名字召回**：`/templateName <data>` 显式调用，不是模糊匹配

---

## 为什么需要任务模板

### 路线记忆的局限

第三期路线记忆解决了导航问题：
```
商品管理 → 发布商品 → 标品发布
基础信息在 tab1，规格参数在 tab2，价格在 tab3
```

但它不回答：
- 用户的 `price_cny` 字段对应平台的哪个输入框？
- 填入前需要转换吗（乘以 1.15？截断到 60 字符？）
- 有哪些坑每次都会踩（分类必须选到第三级、保存按钮在右上角）

### 任务模板补全的三个维度

| 维度 | 来源 | 例子 |
|---|---|---|
| **路线** | 第三期路线记忆 | "商品管理 → 发布商品 → 标品发布" |
| **字段映射** | 本期新增 | `price_cny → 建议零售价（× 1.15，保留两位小数）` |
| **已知坑** | 本期新增 | "分类选择要到第三级才能保存" |

三者结合，用户第二次调用时只需提供数据：
```bash
/上品 {"product_name": "鼠标", "price_cny": 89}
```

模板告诉模型：
- 怎么走到上品页面（路线）
- 每个字段填到哪里、怎么转换（字段映射）
- 哪些步骤容易出错（已知坑）

---

## 技术理念

### 1. 人机协作，不是 LLM 决定一切

**两条创建路径，地位完全平等**：

**Path A（LLM 辅助）**：
```
用户带着智能体走一遍任务
  ↓
任务结束后问："Save this as a reusable template? [y/N]"
  ↓
用户回答 y
  ↓
LLM 从轨迹生成 markdown 初稿
  ↓
写入 memory/templates/<account>/<name>.md
  ↓
用户用任何文本编辑器打开、修改、完善
```

**Path B（人工编写）**：
```
用户直接在 memory/templates/<account>/ 下新建 <name>.md
  ↓
按格式填写 frontmatter + 三个部分
  ↓
保存即生效
```

**LLM 的角色**：建议者，不是决策者。它生成初稿，用户拥有最终编辑权。

**对比 legacy/skill（已废弃 2800 行）**：
- Legacy skill：YAML + 选择器 + 固定步骤序列，程序员才能写
- 任务模板：markdown + 中文 + 自然语言，运营、采购、客服都能改

### 2. 规则不存值，模板才能复用

**错误示范**（存值）：
```markdown
# 字段映射

- `price_cny` → 建议零售价（填 102.35）
```

上次填的 102.35 变成了"规则"，下次调用会重复应用。模板退化成一次性脚本。

**正确示范**（存规则）：
```markdown
# 字段映射

- `price_cny` → 建议零售价（乘以 1.15，保留两位小数）
```

规则跨调用稳定，数据每次从命令行传入。这是复用的前提。

**蒸馏器的核心约束**：它必须输出规则，不能输出值。输入包含原始数据对比，才能判断"填的值 ≠ 用户的数据"（有转换）还是"填的值 = 用户的数据"（直接映射）。

### 3. 按名字召回，不是按目标相似度

| 维度 | 路线记忆（第三期） | 任务模板（第四期） |
|---|---|---|
| **召回方式** | 模糊匹配：词重合打分，自动找最匹配的 | 精确查找：用户显式调用 `/templateName` |
| **用户感知** | 被动：用户说"改价格"，系统自动注入路线提示 | 主动：用户明确知道要用哪个模板 |
| **适用场景** | 探索性任务：不知道有没有记忆 | 已知的重复性工作流：明确调什么模板 |

**为什么不用模糊匹配**：
- 模板更重（路线 + 字段映射 + 已知坑），错误注入代价高
- 用户显式调用 `/上品` 时，期望是"执行这个模板"，不是"找相似的"
- 按名字召回更确定，但要求用户记住模板名 → 合理权衡，因为模板是"我知道我在调什么"的场景

### 4. 上下文注入，不是执行控制

**模板不是脚本**：
```
模板内容 → 注入到 system prompt
  ↓
模型读模板 → 仍然自己看页面 → 自己决策每一步
  ↓
每次写操作 → 仍然过 gate → 仍然弹确认卡
```

**和 legacy/skill 的本质区别**：
- Legacy skill：独立执行循环，跳过感知，动作序列重放 → 页面变了就死
- 任务模板：同一个 loop，模板只是"给模型的说明书"，模型仍然看活页面

**注入顺序**（从强到弱）：
```
system prompt
  ↓ 注入点
模板上下文（显式调用）
  ↓
路线记忆（地标检查通过）
  ↓
纠正记忆（site_knowledge + working_strategy）
  ↓ 会话历史
...
```

模板在最前，因为它是用户这次显式选择的；路线次之，因为它刚通过地标验证；纠正记忆最后，因为它是历史积累。

---

## 模板文件结构

### Frontmatter（必填，机器可读）

```yaml
---
name: 上品                                    # 模板名称，对应文件名
goal: 在电商平台发布新商品                     # 一句话目标
account: my-store                             # 哪个账号
origin: https://seller.example.com            # 哪个站点
capturedAt: 2026-07-31T10:00:00Z             # 创建时间（ISO 8601）
---
```

五个字段全部必填，缺一不可。解析失败 → 模板不可用。

### 正文三节（必填，自然语言）

**1. 路线（# 路线）**

怎么走到目标页面，和第三期路线记忆格式一致：
```markdown
# 路线

商品管理 → 发布商品 → 标品发布

基础信息在 tab1，规格参数在 tab2，价格在 tab3
```

**约束**：
- 自然语言，无选择器（`@e5`、`css=`、`xpath=` 都被拒绝）
- 描述位置，不描述动作："字段在 tab2"，不是"点击 tab2"
- 可以从已有路线记忆复制，也可以 LLM 重新生成

**2. 字段映射（# 字段映射）**

用户数据如何对应到平台字段，包含转换规则：
```markdown
# 字段映射

- `product_name` → 商品标题（截断到 60 字符）
- `price_cny` → 建议零售价（乘以 1.15，保留两位小数）
- `spec_table` → 属性表，逐行填写键值对
```

**格式**：每条一行，`数据字段名`（反引号）→ 平台字段名（转换规则）

**蒸馏器如何推断**：
```
输入：instruction = "name is 鼠标, price is 89"
     steps = ["fill 商品标题 with 鼠标 (truncated)", "fill 建议零售价 with 102.35"]
            
推断：89 * 1.15 ≈ 102.35 → 规则是 "乘以 1.15"
     "鼠标" 被截断 → 规则是 "截断到 N 字符"（N 从平台限制推断）
```

**3. 已知坑（# 已知坑）**

每次都要注意的步骤、容易出错的地方：
```markdown
# 已知坑

- 分类选择要到第三级才能保存
- 保存草稿在右上角，不是底部的"立即发布"
- 商品标题不能包含特殊字符
```

**来源**：
- 轨迹中的重试（步骤反复执行 → 提取为坑）
- 用户在确认卡上的纠正（纠正 → 坑）
- 用户手动补充（Path B 直接写）

---

## 实现架构

### 存储层：TemplateStore

```typescript
class TemplateStore {
  list(account: string): Promise<TemplateMeta[]>
  read(account: string, name: string): Promise<Template | undefined>
  write(account: string, name: string, content: string): Promise<void>
}
```

**文件位置**：`memory/templates/<account>/<name>.md`

**和 JSONL 存储的区别**：
| 维度 | JSONL（纠正/路线） | Markdown（模板） |
|---|---|---|
| **格式** | 一行一条 JSON | 一文件一模板 |
| **可读性** | 需要解析 | 文本编辑器直接打开 |
| **编辑性** | 手改易出错 | 随便改 |
| **查询** | 读一个文件，过滤 | 读文件系统，按文件名查 |

**权衡**：查询变慢（文件系统操作），但人类可编辑性大幅提升。模板数量不会像纠正记忆那样膨胀（几十条 vs 几百条），查询成本可接受。

### 蒸馏层：distillTemplate

```typescript
distillTemplate(
  input: {
    instruction: string,      // 用户原始请求（含数据）
    summary: string,           // 智能体总结
    steps: string[],          // 步骤序列（purposes，非 argv）
    account: string,
    origin: string,
    corrections?: string[],   // 确认卡上的纠正
  },
  llm: LlmClient,
): Promise<
  | { keep: true; markdown: string; suggestedName: string }
  | { keep: false; reason: string }
>
```

**输入三样东西对比**：
- `instruction`：用户说的数据（"price is 89"）
- `steps`：实际填的值（"fill 建议零售价 with 102.35"）
- 对比 → 推断转换规则（89 → 102.35 = × 1.15）

**输出完整 markdown**：
```markdown
---
name: <LLM 建议的名字>
goal: <LLM 提取的目标>
account: <填充真实值>
origin: <填充真实值>
capturedAt: <填充当前时间>
---

# 路线
<LLM 提取>

# 字段映射
<LLM 推断>

# 已知坑
<LLM 从重试/纠正中提取>
```

**拒绝条件**：
- 纯浏览任务（无数据输入）
- 只填一两个字段，无转换（不值得模板化）
- 输出包含选择器（`@e5`、`css=`、`xpath=`）
- 输出不是有效 markdown（缺 frontmatter 或三节之一）

**asymmetry**：和 distillRoute 一样，蒸馏器对不确定性零容忍。坏模板比没模板更糟，因为用户显式调用它时期望它能用。

### 注入层：renderTemplate

```typescript
renderTemplate(
  template: Template,
  data: Record<string, unknown>,
): string
```

**渲染结果注入到 system prompt**：
```markdown
## Task template: 上品

Goal: 在电商平台发布新商品

**Your data for this run:**

```json
{
  "product_name": "无线鼠标 X200",
  "price_cny": 89
}
```

**How to complete it (from the template):**

# 路线

商品管理 → 发布商品 → 标品发布

# 字段映射

- `product_name` → 商品标题（截断到 60 字符）
- `price_cny` → 建议零售价（乘以 1.15，保留两位小数）

# 已知坑

- 分类选择要到第三级才能保存

This template was explicitly invoked for this session. Follow it to complete
the task, mapping the data above to the platform fields as described. Every
write operation still requires confirmation — the template shortens navigation
and explains field mappings, it does not bypass the gate.
```

**措辞关键点**：
- "explicitly invoked" → 比路线更强的 framing（用户主动选的）
- "mapping the data above" → 明确数据来自命令行，不是模板里写死的
- "does not bypass the gate" → 每次写仍然确认

### CLI 层：parseTemplateInvocation

```typescript
/templateName <JSON data>
  ↓ 解析
{ name: "templateName", data: {...} }
  ↓ 传给 kernel
runTurn(session, instruction, signal, templateContext)
```

**解析逻辑**：
```typescript
const match = /^\/([^\s{]+)\s*(.*)$/.exec(instruction);
const name = match[1];  // 模板名
const rest = match[2];  // JSON 或空

// rest 为空 → data = {}
// rest 是 JSON → 解析为 data
// rest 不是 JSON → 报错，返回 undefined
```

**错误处理**：
```
/上品 {"name": "鼠标", "price": 89}  → 解析成功
/上品 {}                              → 解析成功，data = {}
/上品                                 → 解析成功，data = {}
/上品 not-json                        → 报错："Could not parse template data as JSON"
```

**和内置命令的区分**：
```
if (instruction.startsWith('/permission')) → 内置命令
if (instruction.startsWith('/memory')) → 内置命令
if (instruction.startsWith('/profile')) → 内置命令
if (instruction.startsWith('/')) → 尝试解析为模板调用
```

任何不是内置命令的 `/xxx` 都被当作模板名。找不到 → 静默失败（`recallTemplate` 返回 `''`）。

### Kernel 层：模板上下文传递

```typescript
async runTurn(
  session: Session,
  instruction: string,
  signal?: AbortSignal,
  templateContext?: { name: string; data: Record<string, unknown> },
)
```

**注入时机**：round 2+（和记忆/路线一样）

```typescript
if (templateContext && !templateInjected) {
  templateInjected = true;
  templateNotes = await memory.recallTemplate(
    templateContext.name,
    templateContext.data,
    signal,
  );
}
```

**注入顺序**（splice 到 view[1]，system prompt 之后）：
```
[templateNotes, routeNotes, memoryNotes].filter(Boolean)
```

模板最前 → 路线次之 → 纠正记忆最后。

**只注入一次**：
- `templateInjected = true` 后不再召回
- 模板是"任务级"提示，不是"轮级"提示
- 和路线不同（路线每轮重试，因为地标在目标页才解析）

### MemoryPort 层：offerTemplate

```typescript
async offerTemplate(run: FinishedRun, signal?: AbortSignal): Promise<void>
```

**调用时机**：任务成功结束后，两个 done 出口都挂钩：
1. Prose ending（loop.ts:274）
2. `finish` tool with outcome='done'（loop.ts:358）

**调用顺序**：
```typescript
await maybeOfferRoute(trajectory, instruction, summary, signal);
await maybeOfferTemplate(trajectory, instruction, summary, signal);
```

路线先问，模板后问。路线是轻量问题（"记住这个流程吗？"），模板是重量问题（"存成可编辑模板吗？"）。

**过滤条件**（在 `maybeOfferTemplate` 中）：
```typescript
if (!this.deps.memory?.offerTemplate) return;  // 没有模板存储
if (trajectory.writes === 0) return;            // 纯浏览任务
```

**用户拒绝**：
```
Save this as a reusable template? [y/N] n
  ↓
什么也不做，任务已经成功，记忆是可选的
```

**失败吞掉**：
```typescript
try {
  await offerTemplate(...);
} catch {
  // 记忆是加速器，不是依赖
}
```

蒸馏失败、写文件失败 → 不影响任务本身的成功。

---

## 验证方法

### Change A：存储 + 蒸馏器

**验证脚本**：`fixtures/verify-template-storage.ts`

**测试内容**：
1. Path B（手写）：创建 markdown → 读回 → 验证结构（frontmatter + 3 节）→ 7/7 pass
2. Path A（蒸馏）：mock 轨迹 → LLM 生成 → 写入 → 读回 → 验证结构
   - 需要 LLM_API_KEY，不存在时跳过（不计为失败）

**成功标准**：
- 手写模板能读回，frontmatter 解析正确
- 模板内容包含三个必填节：`# 路线`、`# 字段映射`、`# 已知坑`
- `list()` 返回模板列表

### Change B：CLI 调用 + 上下文注入

**验证脚本**：`fixtures/verify-template-cli.ts`

**测试内容**：
1. 模板检索：`templateStore.read(account, name)` → 9/9 pass
2. 模板渲染：`renderTemplate(template, data)` 包含：
   - 模板名
   - 用户数据（JSON 块）
   - 路线部分
   - 字段映射部分
   - 已知坑部分
3. CLI 解析：
   - `/test-product {"name": "Mouse", "price": 99}` → 正确解析
   - `/test-product {}` → data = {}
   - `/test-product` → data = {}

**成功标准**：所有格式正确解析，渲染输出包含所有部分。

### Change C：offerTemplate 调用

**验证脚本**：`fixtures/verify-template-offer.ts`

**测试内容**：
1. 用户接受 → 模板文件创建 → 读回验证结构
2. 用户拒绝 → 没有文件创建
3. `writes === 0` → `maybeOfferTemplate` 过滤（测试时绕过过滤，验证 offerTemplate 本身可调用）

**成功标准**：11/11 检查通过：
- offerTemplate 被调用
- 模板文件存在且结构正确
- 拒绝时不创建文件
- 过滤逻辑在 kernel 层工作

---

## 已知限制与未来方向

### 限制 1：端到端验证未覆盖

**当前验证范围**：
- 存储 + 蒸馏（单元）
- CLI 解析 + 渲染（单元）
- offerTemplate 调用（集成）

**未覆盖**：
- 真实浏览器 + 真实 LLM 的完整流程
- 模板注入后智能体是否真的自主完成任务
- 字段映射规则是否被正确应用

**原因**：端到端需要 LLM API + 浏览器，成本高且不稳定。路线图的成功检查（"完整走一遍上品流程 → 记成模板 → 新会话用 `/上品 <数据>` → 自主完成"）留待手动验证。

### 限制 2：字段映射只是提示，不是执行

**当前行为**：
```markdown
# 字段映射

- `price_cny` → 建议零售价（乘以 1.15，保留两位小数）
```

这段文字注入给模型，模型读后自己决定怎么填。如果模型理解错误（比如忘记乘 1.15），没有代码强制。

**为什么不强制**：
- 强制意味着解析字段映射 → 变成 DSL → 违反"自然语言"原则
- 模型理解自然语言的能力足够强（这是赌注）
- 用户可以在模板里把规则写得更明确（"必须乘以 1.15"）

**风险**：模型漏看或误解映射规则 → 填错值 → gate 会拦住（确认卡会显示错误值）。

### 限制 3：模板过期检测缺失

**路线记忆的过期检测**：地标解析（代码检查，确定性）

**模板没有过期检测**：
- 字段映射过期（平台改了字段名）→ 模型看不到对应字段 → 卡住或问用户
- 已知坑过期（平台修复了坑）→ 无害，多余的提示而已

**为什么不做**：
- 地标过期是"指错地方"（高风险），字段映射过期是"找不到字段"（低风险，模型会问）
- STALE 论文（2605.06527）证明 LLM 自判过期准确率只有 55.2%，不可靠
- 代码检查字段映射需要解析平台页面结构 → 成本高，收益低

**用户的应对**：模板不工作时，手动打开 `.md` 文件编辑或删除。

### 方向 1：更丰富的映射规则表达

**当前**：自由文本，完全依赖模型理解

**未来可能**：
- 支持简单的结构化规则（`× 1.15`、`truncate(60)`、`uppercase()`）
- 仍然是自然语言嵌入，不是独立 DSL
- 例：`price_cny → 建议零售价 [× 1.15, round(2)]`（方括号内是结构化规则）

### 方向 2：模板版本管理

**当前**：一个模板一个文件，覆盖式更新

**未来可能**：
- git 友好：模板文件放在 git 仓库，用 git 管理版本
- 模板 diff：对比两个版本的模板，看改了什么
- 回滚：平台改版后模板不工作，回滚到旧版本

### 方向 3：模板组合

**当前**：每个模板独立，无依赖关系

**未来可能**：
- 模板引用模板：`/上品` 内部调用 `/登录` 模板（如果未登录）
- 模板继承：`/上品-简化版` 继承 `/上品`，只改字段映射
- 工作流编排：`/批量上品` 循环调用 `/上品`，每次传不同数据

但需要注意：CLAUDE.md 明确排除"固定步骤工作流引擎"，组合必须是轻量级的、LLM 可理解的，不是 DSL。

---

## 参考文献

### 研究基础

同第三期路线记忆，任务模板建立在相同研究基础上：

**AWM (Agent Workflow Memory, 2409.07429)**
- Trace-induced workflows（从轨迹归纳工作流）在 Mind2Web 上达到 51.1% 首次成功率
- 本项目的蒸馏器（distillRoute + distillTemplate）直接采用这个方法

**STALE (2605.06527)**
- 模型自判记忆有效性准确率 55.2%
- 结论：不可依赖 LLM 做过期检测，必须用代码
- 路线记忆用地标解析（代码），模板没做过期检测（见"已知限制"）

**Memp 论文（Memory as Prompt, 记忆增强智能体的失效模式研究）**
- 失败时改写记忆（而不是追加）比 append-only 强 0.7 分 + 减少 14 步
- 第五期（失败反向更新）将基于这个发现

### 本项目特有设计

**人机协作**：
- LLM 生成初稿，用户编辑定稿（两条路径平等）
- 来自 PRODUCT.md："Skills work backwards"（先做，再记）

**自然语言模板**：
- 不是 DSL、不是选择器、不是 JSON schema
- 目标用户：不具备计算机知识的其他行业（电商运营、采购、客服）

**规则不存值**：
- 区分规则（`× 1.15`）和值（`= 299`）
- 蒸馏器通过对比原始数据和实际填值来推断转换规则

这些设计没有直接对应的学术论文，来自产品定位和实际需求。

---

## 版本历史

**2026-07-31 第四期完成**
- Change A (9e99128): 存储 + 蒸馏器，markdown 文件 + 自然语言组织
- Change B (04aedf4): CLI 调用（`/templateName <data>`）+ 上下文注入
- Change C (c7161a8): offerTemplate 集成，任务结束后提供

**下一步：第五期 — 失败反向更新**

模板和路线都可能过期。当 Location 类失败发生在消费了某条记忆的步骤上 → 那条记忆降权或改写。这是"自学习"的闭环。
