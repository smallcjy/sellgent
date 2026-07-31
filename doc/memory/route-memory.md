# 路线记忆技术文档

## 概述

路线记忆（route memory）是 sellgent 记忆系统的第三个组成部分，用于存储和重用从真实任务轨迹中归纳出的导航路径。它不是用户手写的脚本，而是从 agent 成功完成的任务中自动提取的"去某地的方向"。

**核心价值**：将探索型任务转化为路线重用，减少重复导航的轮次消耗。

## 技术理念

### 为什么需要路线记忆

Web agent 的高成本主要来自两个来源：
1. **探索**：首次访问复杂页面时的试错（tab、折叠分区、多级菜单）
2. **写入**：每次操作都需要人类确认，无法批量

路线记忆针对第一个来源。在电商管理后台这类"深层导航 + 单次写入"的场景中，探索可占总轮次的 60-80%。一个典型案例：
- 首次修改商品价格：16 轮（12 轮导航 + 4 轮操作）
- 再次修改价格：12 轮（8 轮导航 + 4 轮操作）— **25% 缩短**

路线记忆不改变写入的确认流程（那是不可压缩的），但可以把探索变成"跟着地图走"。

### 反模式：为什么不是选择器

很容易想到"记住按钮的选择器不就行了"。这在三个层面都是错的：

**1. 选择器是脆本的** — 页面重构、A/B 测试、i18n 切换都会让它失效。CSS class 改名是最常见的无害变更，但会让 `css=.btn-primary` 全部失效。

**2. 选择器没有失效检测** — 当它坏了，你得到的是"点错地方"或"什么都没发生"，而不是"这个路径已过期"。这是两种完全不同的失败模式：
   - **静默失败**：agent 以为自己在商品页实际在订单页，继续操作 → 改错数据
   - **可诊断失败**：地标不解析 → 路线拒绝注入 → agent 回到探索模式 → 重新学习

记忆系统的设计原则：**错误的行为比没有行为更糟糕**。选择器是"错误行为"的直接来源。

**3. 选择器绕过了理解** — 它让 agent 能够在不理解页面结构的情况下点击，而我们要的恰恰相反：让它通过地标（"tab role=商品信息"）理解"我在哪里"，这样即使路线过期，它仍然能用探索模式完成任务。

### 设计目标

1. **精度优先于召回**：宁可不用，不可用错。一条失效的路线导致的损害（点错页面）远大于不用路线的成本（多探索几轮）。
2. **失效必须可检测**：地标不解析 → 路线拒绝 → agent 回到探索，而不是继续使用已失效的路径。
3. **记忆来源可验证**：路线从真实任务轨迹归纳，不是手写脚本。这保证了每条路线至少在记录时刻是可工作的。
4. **零 LLM 判断**：地标解析、origin 比对、目标匹配都是纯代码逻辑。模型自判记忆有效性的准确率只有 55.2%（STALE, 2605.06527），不可依赖。

## 三道闸门架构

路线注入必须通过三道检查，任一失败即拒绝。顺序从便宜到贵排列，避免浪费快照调用。

### 闸门 1：目标匹配（goal matching）

**输入**：当前请求 vs 存储的路线目标  
**算法**：词重合打分  
**阈值**：0.4（hits / goal_tokens）

```typescript
goalScore("修改商品价格", "更新产品售价") → 0.5  // 通过
goalScore("修改商品价格", "查询订单状态") → 0.0  // 拒绝
```

**为什么不用嵌入**：
1. **精度 > 召回**：返回一条或零条，绝不返回五条里四条是错的。词重合是低召回率（会漏掉语义相似但用词不同的），但高精度（匹配上的大概率是对的）。
2. **样本量太小**：对三条路线调嵌入索引是在对噪声拟合参数。混合检索的天花板是 77.2% vs 纯关键词 57.1%（文献数据），但那是在几千条记录的规模。三条记录的最优策略是接受地板，不要为收益 +20% 付出复杂度 +300% 的成本。

**为什么是 0.4**：经验值。低于 0.3 会匹配到"同一个产品但不同操作"（价格 vs 库存），高于 0.5 会拒绝合理的同义表达。这是一个"可以根据实测数据调整"的参数，目前取中间值。

### 闸门 2：Origin + URL 匹配

**输入**：当前页面 URL vs 路线记录的 capturedAt  
**逻辑**：
```typescript
if (originOf(route.capturedAt) !== originOf(currentUrl)) return '';  // 不同域，拒绝
if (route.capturedAt === currentUrl) return '';  // 已经到了，不需要导航
```

**为什么有两层**：
- `origin` 比对是**安全边界**：不同域的路线不能混用（淘宝的导航不适用于京东）
- `url` 比对是**必要性检查**：已经在目标页了，不需要再次导航

**Opaque origin 陷阱**：`new URL('file://...').origin` 返回字符串 `"null"`，会让所有本地文件合并到一个 origin。解决：显式拒绝 `origin === 'null'`。

### 闸门 3：地标解析（landmark verification）

**输入**：当前页面快照 vs 路线存储的地标  
**逻辑**：`checkLandmarks(liveSnapshot, storedLandmarks)` — 全部解析才通过，一个失败即拒绝

**什么是地标**：
```typescript
{role: 'tab', name: '商品信息'}
{role: 'button', name: '编辑'}
{role: 'region', name: '价格设置'}
```

**为什么是 {role, name}**：
- `role` 是 ARIA role 或语义标签，页面重构时相对稳定
- `name` 是人类可读的标签，i18n 切换时会变，但这是期望的失效（切语言后旧路线应该拒绝）
- **不包含选择器**：选择器是会话级的（`@e123`），跨会话无效。地标是语义级的，只要页面结构未变就有效。

**解析逻辑**：
```typescript
function resolves(snapshot: string, landmark: Landmark): boolean {
  const rolePattern = `role=${escapeRegex(landmark.role)}`;
  const namePattern = `name="${escapeRegex(landmark.name)}"`;
  const regex = new RegExp(`${rolePattern}[^\\n]*${namePattern}`);
  return regex.test(snapshot);
}
```

在快照中找到包含这个 role 和 name 的行即通过。不要求它在同一个元素上（因为快照是拍平的树），只要求"这个 role 和这个 name 都在页面上"。

**为什么全部解析才通过**：一个地标失效就意味着页面结构变了。部分匹配的路线是"可能对可能错"的，遵循"错误行为比没有行为更糟"的原则，拒绝所有不确定的情况。

## 地标选择算法

不是所有元素都适合做地标。选择逻辑：

### 挑选规则（pickLandmarks）

```typescript
const PRIORITY_ROLES = new Set(['tab', 'tabpanel', 'button', 'link']);
const MIN_LANDMARKS = 2;
const MAX_LANDMARKS = 5;
```

1. **优先 tab/button/link**：这些是导航元素，比 `generic` 或 `text` 更稳定
2. **过滤无名元素**：`name=""` 的元素无法识别，不能做地标
3. **过滤长文本**：`name.length > 50` 的可能是段落，不是标签
4. **去重**：同一个 `(role, name)` 只取一次
5. **数量控制**：2-5 个。太少容易碰巧匹配（一个"保存"按钮到处都有），太多增加失效概率

### 选择性验证

在 w3schools HTML Tutorial 首页测试（67 个元素）：
- 通过挑选的地标：10 个
- 选择性：10/67 = 14.9%

这个数字的含义：地标只覆盖 15% 的页面元素，所以即使页面有 85% 的改动（重排、添加内容），只要导航结构（tab、button）不变，地标仍然解析。

## 轨迹记录与归纳

### 何时记录

路线记录发生在任务成功完成后，有两个触发点：
1. 模型主动结束（prose ending, loop.ts:201）
2. 用户调用 `finish` 工具（loop.ts:285）

两个都要覆盖，因为 prose ending 是常见路径。

### 记录什么

```typescript
interface Trajectory {
  steps: string[];              // 每轮的模型输出（精简版）
  writes: number;               // 写操作计数
  snapshotBeforeLastWrite?: string;  // 最后一次写入前的页面快照
  urlBeforeLastWrite?: string;       // 最后一次写入前的 URL
}
```

**为什么是"最后一次写入前"**：
- 写入通常发生在任务的末尾（填完表单 → 保存）
- 写入前的快照包含了"到达目标页"的所有导航步骤
- 写入后的页面可能是成功提示或跳转后的页面，不再适合做地标

**捕获时机**：
```typescript
async function captureArrival(channel: Channel, trajectory: Trajectory) {
  if (await isWrite(command)) {
    trajectory.snapshotBeforeLastWrite = await channel.structure();
    trajectory.urlBeforeLastWrite = await channel.currentUrl();
    trajectory.writes++;
  }
}
```

**顺序是串行的**，因为 channel 是单路复用的（一次只能跑一条命令）。

### LLM 归纳（distillRoute）

不是所有轨迹都适合存为路线。归纳器的职责是过滤和总结：

**拒绝情况**：
1. 单步任务（"打开某页面"不需要路线，直接导航即可）
2. 包含选择器的输出（说明模型在输出代码，不是描述导航）
3. 没有写操作（纯查询任务不存路线）

**接受情况**：
多步骤 + 有写入 + 描述了页面内导航（tab/section/form）

**输出格式**：
```typescript
{keep: true, goal: "修改商品价格", path: "打开商品管理 → 商品列表 → 编辑按钮 → 价格设置 → 修改价格"}
// 或
{keep: false, reason: "single obvious step"}
```

**为什么用 LLM**：因为轨迹包含大量噪音（模型的思考、错误尝试、页面观察），人类写正则无法可靠地提取"导航意图"。但归纳器的决策不影响正确性（拒绝存储只会损失加速，不会导致错误行为），所以可以接受这里的 LLM 判断。

### 用户确认

```typescript
async offerRoute(
  instruction: string,
  summary: string,
  steps: readonly string[],
  ask: (question: string) => Promise<boolean>
): Promise<void>
```

**顺序**：先问用户，再调归纳器。不要在用户拒绝前花掉 LLM 调用。

**询问内容**：
```
Save this task as a navigation route?
If you perform a similar task later, the agent will be able to reuse this path.
The route will be stored in your account-scoped memory.
```

**为什么需要确认**：
1. 用户可能不想记录这个任务（一次性操作、测试数据）
2. 透明度：让用户知道记忆系统在学习什么

## 路线注入策略

### 每轮重试 + 一次性应用

```typescript
let routeAppliedThisSession = false;

// 每轮开始时
if (!routeAppliedThisSession) {
  const route = await memory.recallRoute(instruction, signal);
  if (route) {
    inject(route);
    routeAppliedThisSession = true;
  }
}
```

**为什么每轮都试**：地标在目标页抓的，路线描述的是页内导航。在首页时地标不解析是正常的（还没走到），不是路线失效。所以要每轮重试，直到导航到目标页附近时地标才会解析。

**为什么只应用一次**：路线是"去某地的方向"，到达后重复它会让 agent 原地重新开始。注入一次后设标志位，不再重复。

**避免重复快照**：
```typescript
let lastRejectedAt = '';

async recallRoute(request: string): Promise<string> {
  const route = bestRoute(request, await store.routes());
  if (!route) return '';
  
  const url = await channel.currentUrl();
  if (url === lastRejectedAt) return '';  // 同一个 URL 说过 no 就不再问
  
  const snapshot = await channel.structure();  // 贵操作
  if (!checkLandmarks(snapshot, route.landmarks)) {
    lastRejectedAt = url;
    return '';
  }
  // ...
}
```

快照调用是贵的（几百 KB 的 HTML），所以用 `lastRejectedAt` memoize 失败结果。页面变化时 URL 也变，这道门不挡正常导航，只挡原地重试。

### 措辞设计

路线注入的措辞必须精确传达三个信息：

```markdown
## Navigation route (verified)

Goal: {{goal}}

The following route was learned from a previous task. Landmarks have just been 
checked against the page you are on, so this is a currently valid route:

{{path}}

Use this as general directions rather than a script to execute. If the page 
disagrees, believe the page. All confirmations are still required as usual.
```

**关键点**：
1. **"verified"**：地标刚检查过，不是历史缓存
2. **"general directions rather than a script"**：不要一步步执行，而是理解意图后用它引导探索
3. **"believe the page"**：页面观察优先于路线记忆
4. **"confirmations still required"**：路线不绕过写入确认

**为什么强调"不是脚本"**：避免模型进入"执行模式"（机械地按步骤点击），那会让它丧失对页面的观察能力。路线是地图，不是程序。

## 存储与检索

### 折叠与去重

```typescript
async remember(entry: MemoryEntry): Promise<void> {
  if (entry.kind === 'route') {
    const existing = this.entries.find(
      (e) => e.kind === 'route' && e.route!.goal === entry.route!.goal
    );
    if (existing) {
      existing.route = entry.route;  // 用新的替换旧的
      existing.timestamp = Date.now();
      return;
    }
  }
  // ...
}
```

**折叠键**：`goal`，不是 `path`。同一个目标的路线会合并，即使步骤不同。

**为什么**：用户多次"修改商品价格"，页面可能有微小差异（tab 顺序、字段位置），但目标相同。保留最新的一条，而不是积累所有历史变体。

**不折叠的情况**：不同目标的路线永远分开存，即使路径相似。"修改价格"和"修改库存"是两个任务。

### 排除与分离

路线记忆有两个特殊规则：

1. **不进入 recall()**：`recall()` 返回的是"通用知识和观察"，路线不在其中。路线通过专用的 `recallRoute()` 检索。
2. **不提升为 site_knowledge**：路线永远是 account-scoped，不会因为使用次数多而变成全局。

**为什么分离**：路线是操作性知识（如何到达），不是陈述性知识（页面是什么）。混在一起会污染提示词。

### 显示与删除

```
$ npm start -- /memory list
...
Routes (2):
  - 修改商品价格 (captured 2026-07-30T03:42:00.000Z)
  - 查询订单状态 (captured 2026-07-30T03:45:00.000Z)

$ npm start -- /memory forget "修改商品价格"
Removed 1 route(s) matching "修改商品价格"
```

**匹配逻辑**：子串匹配 goal，大小写不敏感。一次可以删除多条（如果多条路线的 goal 都包含这个子串）。

## 验证方法

### 样例驱动（goalMatch.samples.ts, landmark.samples.ts）

表驱动测试，每行一个输入输出对：

```typescript
export const goalMatchSamples: Array<{request: string; goal: string; expect: number}> = [
  {request: '修改商品价格', goal: '更新产品售价', expect: 0.5},
  {request: '修改商品价格', goal: '查询订单状态', expect: 0.0},
  // 26 more...
];
```

**检查**：`actual === expect ? pass : fail`，误差容忍 0.01。

**覆盖**：中英文混合、停用词、CJK 分词、边界情况（空字符串、纯标点、重复词）。

### 端到端验证（verify-route-record.ts, verify-route-recall.ts）

真实模型 + 真实 Chrome，不 mock 任何部分。

**verify-route-record.ts**（单次运行，7 项检查）：
1. 路线已存储
2. goal 存在且非空
3. path 存在且非空
4. path 不包含选择器（`@e\d+`, `css=`, `xpath=`）
5. 地标数组非空
6. 每个地标有 role 和 name
7. 地标在捕获时的快照中全部解析

**verify-route-recall.ts**（三次运行，9 项检查）：
1. Run 1 存储了路线
2. Run 2 轮次减少（12 < 16）
3. Run 2 卡片减少（4 < 6）
4. Run 2 应用了路线（debug 日志匹配 `^route .* applied`）
5. Run 2 完成了任务（output 包含 "Draft saved"）
6. Run 3 没有应用路线（页面地标被改名）
7. Run 3 轮次回到无记忆水平（17 ≈ 16）
8. Run 3 卡片回到无记忆水平（7 ≈ 6）
9. Run 3 仍然完成了任务（output 包含 "Draft saved"）

**Run 3 的意义**：验证地标门在页面变化时确实拒绝了路线，而不是"碰巧没用"。这是失效检测的直接证据。

## 已知限制与未来方向

### 当前限制

1. **词重合是召回率地板**：语义相似但用词完全不同的请求会被拒绝（"修改售价" vs "update price"）。接受这个限制是因为样本量小（3-10 条路线），精度优先。

2. **地标只覆盖导航元素**：页面内容变化（文本、图片、数据）不影响地标，但这也意味着地标无法检测"内容逻辑变化"（比如字段从必填变成可选）。

3. **路径是线性的**：不支持条件分支（"如果 X 则 Y，否则 Z"）。路线假设页面结构在同一域下是稳定的。

4. **单一 origin**：跨域任务（从淘宝跳到支付宝）不会存为一条路线，而是两条分开的。

### 第六期方向（混合检索）

当路线积累到 50+ 条时，词重合的召回率问题会变得显著。届时的升级路径：

1. **双路检索**：词重合（精度）+ 嵌入相似度（召回）
2. **重排序**：前者返回 top-3，后者返回 top-10，取交集后用 cross-encoder 排序
3. **A/B 对比**：测量混合检索的收益是否值得复杂度成本（目标：+15% 召回，<5% 精度损失）

**为什么现在不做**：3 条记录上调嵌入是对噪声拟合。等到有足够的数据再优化。

### 自动失效检测（研究方向）

当前地标失效检测是被动的（尝试注入时发现不解析）。未来可能的主动检测：

1. **定期回放**：每周对存储的路线做一次"空跑"（不执行写入，只检查地标）
2. **版本标记**：页面返回 `X-App-Version` header 时，将版本号附在路线上，版本变化时主动失效
3. **社区反馈**：多个用户的同一路线都失效时，标记为"页面可能变更"

但这些都需要额外的基础设施（定时任务、版本追踪、用户反馈渠道），超出当前范围。

## 参考文献

- **STALE** (2605.06527): Diagnosing and Updating Long-term Memory in LLM Agents — 模型自判记忆有效性 55.2%，证明不可依赖 LLM 做失效检测
- **AWM** (2409.07429): Agent Workflow Memory — trace-induced workflows 在 Mind2Web 上达到 51.1%，证明轨迹归纳的有效性
- **Diagnosing Retrieval vs. Utilization** (2603.02473) — 检索失败 11-46%，利用失败 4-8%，说明精度比召回更关键

## 版本历史

- **74e922f** (2026-07-30) — Change A: 地标解析、挑选、核对
- **e220d44** (2026-07-30) — Change B: 轨迹记录、LLM 归纳、存储
- **885d12b** (2026-07-30) — Change C: 目标匹配、三道闸门、注入
