# 重启计划(Restart Plan)—— 已封存

> **本文档已退休,不再是执行入口。** 重启于 2026-07-28 收尾,Step 0–4 全部完成,产品定义与四层架构由 `PRODUCT.md` 接管,流程由 `CLAUDE.md` 接管。
> 保留原因只有一条:它记录了重启期间**为什么这么做**,包括三处「原计划判断错了」的更正。作为历史查阅,不作为约束。

- 创建日期:2026-07-27
- 封存日期:2026-07-28
- 结束状态:Step 0(地基)/ 1(清场)/ 2(通道+感知)/ 3(闸门+卡片)/ 4(闭环+归因)**全部 DONE**,里程碑 tag `m2-perception` / `m3-gate` / `m4-loop`。Step 4 之后又落地一项计划外改动:权限档位 + 敏感度二轴(见 §9 末行)
- **未做,顺延到重启之后**:Step 5「沉淀」(事后 skill)。它不是架构缺口,是产品增量,不阻塞任何已完成层。Q1(第一组任务集)仍未定,它现在卡的是通过率数字而不是任何代码
- 分支:`main`

---

## 0. 为什么重启

三个症状,一个根因。

| 症状 | 证据 | 根因 |
|---|---|---|
| 出错率高 | 会话模式注册的 6 个工具里没有任何观察工具;`locator.ts` 硬编码中文词表;`extractData.ts` 是空的 `export {}` | 感知闭环没闭合 —— agent 只有「决策—动作」,没有「观察—验证」,重试是盲的 |
| 体感差 | `gate.ts` 以「是不是 product」为 fail-closed 判据,浏览器 subject 恒为 high+sensitive → 每次点击都要手打完整 `yes`;`<REDACTED ARGS>` / `<REDACTED VALUE>` 让用户看不到自己在确认什么 | 需求顺序反了 —— 九个版本的验收都在测治理不变量,没有一条测「任务做成了没有」 |
| 开发吃力 | `doc/` 30,868 行 vs `src/` 12,975 行;每版要 spec + 实现计划 + 研究日志 + ledger + 28 条评测语料;`releaseCorpus.ts` 300 行评测机制被塞进生产代码 | 流程要求在写代码前拥有确定性,而确定性只能从跑起来获得 |

`npm test` 386/387 全绿而产品不能用,这两件事可以同时成立 —— 测的不是同一个东西。

**重启的前提:当作新产品定义,不被现有实现拘束。旧代码只是零件库,不是结构。**

---

## 1. 产品理念(已确认)

**让不写代码的人,把自己的账号安全地交给一个会用浏览器的 agent。**

- **浏览器是唯一对所有人开放的接口。** 有后台的系统都有网页,不是都有 API,有 API 也不是都对个人开放。
- **模型已经会看页面了,缺的是敢不敢交钥匙。** 让 agent 点按钮不是难题;难题是有人愿不愿意把能改价格、能发订单的真实账号交给它,出了事说得清是谁批的。
- **能力人人有,承担能力不是。** Claude Code 强在它的用户能读输出、能纠正、能承担出错。运营人员不能。同样的模型能力,换一个使用者,产品完全不同。

产品的那条线:**不是「能不能点」,是「谁能安全地用」。**

对外一句话:**说人话,它去点。改东西之前先给你看。**

### 与 Claude Code 的关系

Claude Code 能替代当前进度,但替代不了「非技术操作者 + 真实账号 + 可问责」这三者叠加。治理层在新定义下不是技术亮点,是**准入条件**。

---

## 2. 产品形态(已确认)

### 一个入口
一个对话。没有 skill 要写,没有工作流要配,没有 YAML,没有模式切换。

### 三种状态
1. **在做事** —— 默认只显示进展一行话。可展开看细节,默认不展开。
2. **要动东西了** —— 一张卡片 + 浏览器里高亮目标元素:

```
Change price
  iPhone 15 Pro / 256GB
  ¥5,999  →  ¥5,499

The field is highlighted in the browser.
[Enter] confirm   or type a correction
```

用户判断的是**他本来就懂的一件事**(商品对不对、数字对不对),不是 agent 的置信度或风险等级。纠正直接打字:「不是 Pro,是标准版」。

3. **出错了** —— 说清在哪一步断的、页面现在什么样、可以怎么办。不说「操作失败,状态未知」。

### 什么时候问
分界线是**影响面**,不是模型置信度:

| 类别 | 行为 |
|---|---|
| 看、找、翻页、导航 | 不问 |
| 改、提交、发送、上下架 | 问一次,给卡片 |
| 付款、删除、填验证码/密码 | 重确认,要打完整确认词 |

用户可调,但默认必须是这样。

### Skill 反过来
**先干活,干成了才问要不要记住。**

```
Done. Remember this as a shortcut?
  "Change a product's price"
[y/n]
```

用户从不写 YAML,不知道 goal / page_hints / constraints 存在。Skill 从**前置成本**变成**事后收益**。

### 事后能说清
每个动作留下:谁批的、批准时页面什么样、实际做了什么、外部怎么验证的。用户不看,但需要它存在。

---

## 3. 架构形状(已确认)

四层,由外到内。

### 通道层:一个专用通道,只会说浏览器
**不是 bash。** 通用 shell 意味着能在用户机器上跑任意命令,而这个产品的用户正是把真实账号交出来的人。

```
执行浏览器命令(参数是命令行数组,不是 shell 字符串)
  ↓ 不经过 shell,不做字符串拼接,不可能逃逸成其他程序
  ↓ 原样返回底层输出
```

对模型:和 bash 一样自由(完整能力面,文档放 prompt 里)。对系统:能力边界是硬的。

**关键收益:能力接入成本从 O(N) 降到 O(1)。** 旧模式每接一个能力要写 tool 定义 + zod schema + gate 规则 + preview 构造 + 结果映射 + 测试,六份;上游加能力再写一遍。这就是 bug 多、上游能力大量没接进来的原因,`extractData.ts` 里那句 `export {}` 是这个模式的破产声明。

新模式:能力描述放 prompt(是文档,改一行就跟上上游),不放代码。

### 感知层:返回可读事实,不返回状态码
模型要能看到「这个输入框现在是 2999」「按钮文字变成了已保存」,不是 `executed / blocked / unknown`。

**盲眼 agent 的重试还是盲的,失败会累积;明眼 agent 的重试是收敛的。** 这是错误率的根。

配合**渐进披露**:第一层给结构(有哪些区域、哪些可交互元素),第二层按需展开(读这个表格、看这个区域的文字)。不每轮塞整页快照。

### 闸门层:写动词白名单
通道透明了,判断挪到缝上。观察:**浏览器的写操作是个小封闭集** —— 点击、输入、选择、上传、提交类按键,五六个动词。

- 命中白名单 → 解析目标和意图 → 卡片 → 批准 → **立刻执行**(批准和执行之间不能有页面变化)
- 没命中 → 放行

只手工建模那五六个动词,其余能力面免费获得。**新增能力默认是「读」,白名单天然 fail-closed** —— 比旧的「不是 product 就一律 double_confirm」干净得多。

### 内核层:循环 + 失败归因
看 → 决定 → 做 → 再看 → 判断达成。

失败必须能分类,不能分类的失败只能瞎重试:

| 类别 | 含义 |
|---|---|
| 感知失败 | 没看到目标 |
| 定位失败 | 看到了但点错 |
| 执行失败 | 点了但没生效 |
| 意图失败 | 生效了但不是想要的 |

### 自研边界

**自研(简历上会被追问的部分,约 1000–1500 行):**
1. 感知的渐进披露 —— 有限上下文里怎么表达复杂页面
2. 批准凭据的原子性 —— 批准和执行之间怎么保证无缝
3. 失败四分类 —— 分类之后重规划策略有什么不同
4. 评测 —— 任务成功率怎么量

**不自研:** 模型 HTTP 传输、浏览器底层驱动、终端行编辑。自己写不加分。

轻量和自研同时成立。

---

## 4. 开发流程(已确认)

一条总原则:**用最便宜的验证方式,谁便宜谁上。** 跑一次 > 写个测试 > 审一份文档。旧流程正好倒过来。

工作单元从「版本」换成「一次可验证的改动」。

### 硬约束:一次改动 = 一个可运行的成功检查
不设时间预算。约束是:**动手前必须用一句可执行的话说清「怎么算成功」。** 说不清的不许开工;说出来是三句的,拆成三次改动。

旧流程真正的漏洞不是没有时限,是**它允许在任何一次运行发生之前写无限长的散文**。

### 顺序由 skill 强制
```
先跑 → 再改 → 再跑 → 对比
```
第一步「先跑现状」是整条流程的支点。有它,「变好了没有」是观察;没它,只能是判断 —— 而判断已经骗过一次(386/387 全绿)。

### 两个 skill

**`dev-loop`(约 90% 的改动:通道、感知、循环、CLI 表达、Skill 沉淀)**

允许新增的文件**只有轨迹 fixture**,其他一律 0 个。

1. 声明一句成功检查(可执行)。说不清 → 停,先拆
2. 跑现状,记下当前行为(记在对话里,不落文件)
3. 改代码
4. 跑同一句检查,对比
5. typecheck + 相关轨迹回放
6. 提交。提交信息就是记录

不写规格,不写实现计划,不写研究日志。

**`guard-change`(只在真正碰闸门 / 确认 / 审计 / 批准原子性时)**

1. 不变量清单 ≤15 行:「什么绝不允许发生」
2. 优先尝试让它**不可表达**(见 §5 第一层)。做得到 → 不需要测试
3. 做不到 → 录一条违规轨迹,回放必须失败
4. 改代码
5. 跑一次真实写操作
6. 提交

**硬规则:除 `PRODUCT.md` 和不变量清单外,任何新建 `.md` 都要先问用户一次。** 中间产物靠这条断,不靠自觉。

### 常驻上下文只有两份文档
- `PRODUCT.md`(≤150 行:理念、形态、四层架构、非目标清单)
- 不变量清单(≤15 行)

其余全部归档。**归档的意思是不再读。**

一次会话只做一个改动。横跨 spec→plan→implement→verify 的长会话是最贵的模式。

### 取消
- 每版 spec、实现计划、研究日志、28 条评测语料闸门
- 版本号仪式 → 改成持续提交 + 6 个里程碑 tag
- **例外**:改动跨 3 个以上模块、或含不可回滚决策(如换浏览器底座),写 ≤20 行要点进 `doc/decisions/`,一条一行

---

## 5. 测试方式(已确认:取消单元测试,三层替代)

取消单元测试的前提是看清它在守什么。386 个测试里绝大多数守「闸门不能被绕过」—— 这件事**不能靠跑一次保证**,它的失败模式是静默的。所以替代方案不是少测,是换成三种更便宜、信号更强的东西。

### 第一层:让违规不可表达(最优,不需要测试)
把不变量从「断言」改成「结构」。

旧:执行器可以直接执行写动作,靠 `gate.ts` 在前面拦 → 必须写测试证明拦住了。

新:**执行写动作需要一张一次性批准凭据。凭据只能由闸门签发,签发即绑定目标身份和页面状态,用一次即废。**

| 原来要测的 | 现在的结果 |
|---|---|
| 绕过闸门执行写操作 | 拿不到凭据,类型上写不出来 |
| 复用旧批准 | 凭据已废 |
| 批准后页面变了还执行 | 凭据里的页面状态不匹配,自己失效 |

原本三个单元测试 → 0 个。**不能被表达的错误不需要被测试。** 这也是自研内核里最值得讲的一段设计。

### 第二层:轨迹回放(自动化的主网)
不写测试,**录测试**。

一次真实运行产生一条完整轨迹:模型每轮选了什么命令、浏览器返回了什么、闸门怎么判的、人怎么批的、审计写了什么。存成 fixture。

回放时把模型换成录下来的决策序列,把浏览器换成录下来的输出 —— 跑的是自研那一层(闸门分类、批准凭据、验证、失败归因、审计),**没有模型不确定性,完全确定**。

和单元测试的性质差异:
- **作者成本近乎零**:跑一次真实任务存下来就是一个测试,不构造 mock
- **粒度是任务不是函数**:重构内部结构时不会红一片(单元测试最贵的地方就是绑在函数签名上,而现在正要大改结构)
- **边界用例也靠录**:想测「批准后页面变了」,就真的在批准时手动改一下页面,录下来

一条任务一个 fixture。这就是自动化测试的全部。

### 第三层:真实任务集(唯一的发布闸)
真模型 + 真浏览器,跑 §7 的任务集,得出一次通过率 + 失败四分类分布。里程碑处跑全量。

这层不追求确定性,它回答唯一重要的问题:**用起来行不行。**

### 断言什么:审计轨迹的 diff
回放的断言对象不是函数返回值,是**人类可读的审计轨迹快照**:

```
1  navigate    products/12345          (read, no gate)
2  observe     structure               (read, no gate)
3  observe     price field = 5999      (read, no gate)
4  GATE        fill: price 5999→5499   sensitive → confirm
5  APPROVED    human, credential #a1f2, page digest 8c3d
6  fill        price = 5499            executed
7  verify      field reads 5499        success
```

改动后跑回放,看这个文件的 diff。**闸门少了一道、批准被复用了、验证被跳过了 —— 全部直接显示在 diff 里。**

审核对象从散文换成 diff:散文没有失败模式,diff 有。这个产物一物三用:回归断言、代码审查依据、产品的审计能力本身。

### 已知代价与处置
取消单元测试真实的损失是**纯函数的边界条件覆盖变差**,疼在两处:写动词分类器(某命令该判读还是判写)、页面结构渐进披露(大页面怎么截断)。轨迹回放可能录不到这类细失败。

处置:这两处各留一个**表驱动样例文件**(一列输入、一列期望,几十行,和函数放一起)。本质还是断言,但成本远低于 mock 一堆依赖的单元测试。

> 默认值:两个样例文件**留**;不变量清单**落成文件**(和 fixture 放一起)。用户未反对即按此执行,后续可改。

### 现有 386 个测试的处置
- 压在电商领域和已删路径上的 → 随代码一起走
- 压在闸门 / 确认 / 审计上的 → 不迁移,但**它们是不变量清单的原始素材**:先从里面抽出「在防什么」写成 ≤15 行清单,再决定每条走第一层(改成不可表达)还是第二层(录违规轨迹)。`src/agent/gate.test.ts.disabled` 一起挖
- `releaseCorpus.ts`(300 行,为满足规格才存在于 `src/`)→ 删,第三层任务集取代它

### 完成的新定义(四条全中)
1. 这次改动声明的那句「怎么算成功」,在**真实浏览器上**被跑到 ← 新增,也是旧流程唯一缺失的一环
2. `npm run typecheck` 绿
3. 针对性测试绿(闸门档:不变量测试 / 违规轨迹绿)
4. 任务集受影响子集不退化

---

## 6. Agent 内核的取舍(已确认)

**判据不是代码写得好不好,是新契约在哪里变了。** 新架构改了三处内核契约:

1. 结果类型:状态码 → 可读事实
2. 工具分发:6 个强类型工具 → 1 个通道
3. 写授权:内联闸门 → 一次性批准凭据

碰到这三处的重写,没碰到的原样留下。

### 重写(碰契约)
| 文件 | 行数 | 说明 |
|---|---|---|
| `src/agent/loop.ts` | 796 | 内核关切只占约 150 行(多轮编排、abort 传播、会话持久化挂点、上下文预算调用点)—— **逐段搬**;其余是电商 SYSTEM_PROMPT、`executeRead`(函数体是 throw)、`executeWriteBatch`(约 140 行不可达),不要 |
| `src/tools/executionService.ts` | 653 | 凭据模型取代它。可回收三样:动作后评估、`terminal()` 的审计落盘、`replan_required / recovery_required` 状态机骨架 |
| `src/agent/gate.ts` | 235 | 判据整体换掉;**带走两条设计**:风险分级思路、post-policy 不可降级重写 |
| `src/kernel/kernel.ts` | — | 纯装配,跟着新形状重写,几十行 |

### 原样保留(不碰契约)
- `src/llm/client.ts` —— 自研重试循环(不是 SDK 的 `maxRetries`),有意的决定,别动
- 上下文管理:`contextBudget`、`JsonlSessionStore`、压缩与 `minKeepTurns` —— 已自研且与新契约无关。**唯一要改**:`restoreSession` 现在会用旧 SYSTEM_PROMPT 覆盖历史会话里存的 prompt
- `OperationLog` —— 审计落盘;§5 那份可读快照从它长出来
- `BrowserSessionManager` —— 若 fork 留,会话生命周期管理留
- `src/cli/cli.ts` 骨架 —— 行编辑、历史、Ctrl-C 语义;命令面(前缀字符串匹配、`undo`、`workspace ...`)全砍

### 归档不带走
`src/kernel/taskGovernanceRuntime.ts`(568)、`src/governance/`(1,393)、`src/agent/rollback.ts`(519,只能回滚商品价格库存)、`releaseCorpus.ts`。这些不是内核,是上一版规格的实现。

### 怎么重写:另起一份,不要原地改
**不要在 `loop.ts` 里演化。** 原地改意味着旧的 6 工具强类型路径和新通道路径必须同时存在、同时过 typecheck —— 现有那两条重复的 `execute` / `executeGovernedWrite` 就是这么来的。第二次会更糟,因为这次差异在类型层。

做法:新内核目录另起,从旧代码**有意识地搬**上面列的段落。Step 4 收尾时旧内核整体进 `legacy/`。

### 对简历的影响是正向的
重写后自研含量**上升**,代码量还降了。现在自研的 796 + 653 行大头是电商领域逻辑和遗留批处理;重写后的 1000–1500 行全部是四项内核关切。前者讲出来是「我实现了一套规格」,后者是「我做了一个 agent 内核」。

---

## 7. 未决问题

Q1 卡的是 Step 5,不卡 Step 3(见 Step 3 记录)。Q2 已在 Step 2 中定案。

### Q1:第一组任务集 —— 什么角色、哪个站点、哪 15–20 条任务、每条怎么算成功
这一条同时定义:
- 「高度可用」的判据(凭体感判断已经骗过一次,不能再来一次)
- 感知层要多强(单页表单 vs 多步向导对观察工具要求不同)
- 简历上那个数字的分母

候选(用户已有环境和 token):**Shopify dev store 店铺运营**。任务如:查某商品当前价格 / 改单个商品价格 / 批量看库存 / 改某商品库存 / 查昨天订单 / 看某订单详情 / 标记订单已发货 / 改商品标题 / 加商品标签 / 下架某商品 …… 凑到 15–20 条,每条写清「怎么算成功」。

**Step 3 实践修正了原来的一条判断:** 原文写「Q1 不定,闸门分界线定不下来」。不对 —— 闸门的**三分法**(读放行 / 写要卡片 / 未分类拒绝)是结构判断,不含领域知识,Step 3 已用 example.com 验收完成。Q1 真正决定的只是写操作内部的**分档**:哪些从 `confirm` 升级成「要打完整确认词」。这一档现在统一走 `confirm`,等任务集出来再细分,不阻塞任何前置步骤。

**状态:未定。最迟在 Step 5 开工前定。**

### Q2:vendored Rust fork(`vendor/`)留不留 —— **已定:不留**(2026-07-27)

判据只有一条:**它能不能接管用户已经登录的真实 Chrome**(带 cookie、过了二次验证的会话)。

**结论:能,但不需要 fork —— 上游发布版已经带这两条路径。** 已实测:

| 路径 | 实测结果 |
|---|---|
| `--profile <dir>` | 可用。localStorage 写入后跨 **3 个独立 session、2 次浏览器关闭**读回原值(`sgvalue`)。用户自己的 profile 目录即真实登录态 |
| `--auto-connect` | 上游已实现,attach 到运行中的 Chrome。本机未验证成功,原因已定位:普通启动的 Chrome 没开 `--remote-debugging-port`(9222 无端点),不是能力缺失 |

发布版同时带 snapshot refs 与结构化 diff —— 这几样正是 fork 当初被维护的理由。于是 submodule + 4 个构建脚本 + 根目录 104 MB exe 的维护面全部省掉,**已在本步删除**(`.gitmodules`、`scripts/*agent-browser-fork*`、`package.json` 三个 script)。

遗留:两条路径都需要用户侧配合(`--profile` 要求 Chrome 没占着 profile 锁;`--auto-connect` 要求 Chrome 带调试端口启动)。这是**产品体验问题,归 Step 3**,不是架构问题。

---

## 8. 执行步骤

> 每步完成后:把状态改成 `DONE`,在 §9 记一行。

### Step 0 — 立地基 `DONE`(2026-07-27)
产出:
1. `PRODUCT.md`(≤150 行):§1 理念 + §2 形态 + §3 四层架构 + **非目标清单**(不做工作流引擎、不做通用 shell、不要求用户写 skill、不做 UI)
2. 重写 `CLAUDE.md`:换成新理念 + §4 流程三档 + §5 测试三层。删掉旧的 9 条不变量与每版 spec 要求
3. 新增 skill:`.claude/skills/dev-loop/`、`.claude/skills/guard-change/`
4. 废掉旧流程 skill:`version-spec-writer`、`version-implementation-planner`、`version-roadmap-planner`、`version-code-implementer` → 移入 `.claude/skills/_archived/`(`api-doc-browser`、`drawio-skill`、`skill-creator`、`software-copyright-materials` 保留)

完成检查:新会话只读 `PRODUCT.md` + `CLAUDE.md` 就能知道产品是什么、改动走哪档流程。

**已验证**:用一个无历史上下文的子 agent 冷读这两份文件,6 个问题(产品是什么/与 Claude Code 的区别/四层架构/感知改动走哪档及第一步/确认判据改动走哪档及核心方法/完成的定义)全部答对。

冷读同时暴露的空缺,已分别处置:
- 命令入口缺失(`dev-loop` 第 2 步会卡死)→ 已在 `CLAUDE.md` 补 Commands 一节,并明确标出轨迹回放和任务集 runner **尚未建成**
- 表驱动样例文件与「0 新文件」矛盾 → 已在 `CLAUDE.md` 写明是显式例外,命名 `*.samples.ts`
- 提交约定缺失 → 已在 `CLAUDE.md` 补
- 轨迹 fixture 的位置/格式/录制方式 → **Step 3 产出**,现在写就是凭空编造
- 写动词白名单的确定列表、sensitive 判定落点、用户如何挪动分界线 → **Step 3 产出**,依赖 Q1
- 任务集实体与基线 → **Step 5 产出**,依赖 Q1
- 代码地图(四层各落在哪些文件)→ **Step 1 清场后才稳定**,届时补进 `PRODUCT.md`
- `dev-loop` 与 `guard-change` 在感知层可能重叠(改感知若改变 gate 看到的页面事实)→ 裁决规则待 Step 3 闸门成形后补;暂行判据见 `guard-change`「失败模式是否静默」

### Step 1 — 清场 `DONE`(2026-07-27)

**实际结果:** `src/` 从 12,975 行降到 5,980 行;`legacy/` 收 11,790 行;typecheck 绿。

**归档顺序的经验**:先搬走归档面、让 typecheck 报错,报错点就是「保留面依赖了归档面」的精确清单 —— 比事先猜准。据此发现四处单点依赖并就地解决:
- `agent/types.ts` 只为 `Tool` 类型存在 → 整体归档;`ToolCall` 三字段搬到 `src/llm/types.ts`(它本就是 LLM 协议,不是内核)
- `logging/operationLog.ts` → 摘掉 `GovernedOperationLedger` 与 lineage 依赖,`RiskLevel`/`Decision` 就地定义,保留 `OperationLog` 本体
- `config/config.ts` 370→253 行,摘掉 shopify / order / workflow / platform 四段电商配置与 token 自愈块
- `trace/` 一度误归档 → 撤回保留面(审计轨迹要用)

**`cli.ts` 整体归档**:它的骨架(行编辑、历史、Ctrl-C)是保留面,但命令面和 kernel 装配纠缠在一起。Step 2 从 `legacy/cli/cli.ts` 搬骨架,而不是在 Step 1 就地改。

**⚠️ `npm start` 当前会崩** —— `src/index.ts` 已归档,新内核在 Step 2 建。这是预期的中间态。

**未动(需用户拍板)**:`shopify_token.json`(含凭证)、`sellgent.exe` + `dist/`(共约 205 MB,均已 gitignore)、`.claude/worktrees/`(40+ 残留)。

<details><summary>原计划(供对照)</summary>
**原则:不删,先归档。`legacy/` 是待回收零件库,不是垃圾桶。**

`src/` 保留:`llm/client.ts`、`cli/` 骨架、`logging/operationLog.ts`、`session/`、`config/`、`browser/browserSessionManager.ts`(若 Q2 = 留)。

移入 `legacy/`:`governance/`、`kernel/taskGovernanceRuntime.ts`、`agent/rollback.ts`、`agent/loop.ts`、`tools/executionService.ts`、`agent/gate.ts`、`domain/`、`platform/shopify/`、`skill/`、`authoring/`。

直接删(死物,无回收价值):
- `src/tools/extractData.ts`(空 `export {}`)、`fillForm.ts`、`waitFor.ts`、`tools/index.ts`、`llm/stubClients.ts`、`agent/_REFACTOR_NOTE.ts`
- `src/governance/releaseCorpus.ts`(先从 §5 抽完素材)
- 根目录:`REFACTOR_TODO.md`、`REFACTOR_COMPLETE.md`、`demo-v0.7.0.ts`、`debug-snapshot.js`、`src/mock_deleted_notice.md`、`data/products.json`、`shop_probe.json`、空 `example/`
- `src/agent/gate.test.ts.disabled` —— **先挖出不变量素材再删**

**需用户确认才动:**
- `shopify_token.json` —— 含凭证,由用户自己删或明确授权
- `sellgent.exe`(104 MB,已 gitignore)—— 移出仓库路径
- `.claude/worktrees/` —— 40+ 个残留 agent worktree,占大量磁盘

`doc/` 归档:`arch&plan/`(24 份)、`specs/version_specs/`(5 份)、`specs/notes/`(29 份)、`specs/road_maps/` → 全部进 `doc/archive/`。
保留在 `doc/`:`RESTART_PLAN.md`(本文件)、`specs/deferred_features.md`(瘦身成一行一条)、`specs/notes/build_vs_reuse_boundary.md`。
**新建一份**`doc/rejected_alternatives.md`:从 29 份决策日志里抽「方案 + 否决理由」,一条一行。防止反复讨论已想清楚的事。

`package.json`:现在还叫 `ecom-agent` / 「电商运营 Agent」,按新定义改名;删 `shopify:token` 脚本;`test` 脚本改成跑轨迹回放。

完成检查:`npm run typecheck` 绿(此时可运行面很小),`git status` 里没有未归类的残留物。

</details>

**实际与计划的差异**:`deferred_features.md` 未瘦身保留 —— 163 行里绝大多数是电商时代条目,逐条筛选本身就是流程包袱的复发。整份留在 `doc/archive/pre_restart/`,需要时翻。`build_vs_reuse_boundary.md` 捞回 `doc/notes/`。`doc/rejected_alternatives.md` 未建,理由同上:29 份决策日志的抽取成本高于收益,留在归档里可查。

### Step 2 — 通道 + 感知 `DONE`(2026-07-27)

**成功检查(一句话):** 对 agent 说「打开 example.com,告诉我标题和正文」,它自己完成并答对,全程没有手写 selector;审计日志显示这一轮全是读、没有闸门步骤。

**结果:两条都跑到了。** 真实浏览器 + 真实模型,4 轮:`navigate` → `snapshot` → `read` → 终止并答对(标题 `Example Domain`,正文两句话)。审计日志 4 条 `browser_command` 记录,`verbClass` 全为 `read`,零 `gate` 记录。

产出(`src/` 新增约 900 行):
| 文件 | 作用 |
|---|---|
| `channel/exec.ts` | `execFile` + argv 数组,`shell: false`。不拼字符串,逃逸不出去 |
| `channel/binary.ts` | 定位已安装的 browser CLI(`BROWSER_CLI_PATH` → npm global → PATH) |
| `channel/verbs.ts` | 读/写动词两张表 + **第三条分支:未分类 → 拒绝**。fail-closed 的落点 |
| `channel/verbs.samples.ts` | 表驱动样例(§5 明示的例外),35 行输入/期望 + 自带 checker |
| `channel/channel.ts` | 通道正门:分类 → 读放行 / 写拒绝(Step 3 换成凭据)/ 未分类拒绝 |
| `perception/perception.ts` | 渐进披露:结构(第一层)→ 读内容(第二层)→ 等条件 |
| `perception/capabilities.ts` | 能力文档,自己写的(描述 sellgent 通道,不是 agent-browser 的 README) |
| `kernel/loop.ts` `prompt.ts` `tools.ts` | 循环 + 单通道工具定义 + system prompt |
| `cli/cli.ts` `index.ts` | 从 `legacy/cli/cli.ts` 搬骨架(行编辑、历史、Ctrl-C),命令面全砍 |

**过程中改掉的一个自己的错**:最初把 `open` / `goto` / `navigate` 放进写表,结果 agent 连页面都到不了,纯读任务不可能完成。`PRODUCT.md` §2 的影响面表写的是「看、找、翻页、导航 → 不问」—— 导航不改任何用户账号被评判的东西。已改为读,样例文件同步更新(样例文件就是这个决定的记录)。

**顺带补上的**:kernel 拿着 `OperationLog` 却从不调用 —— 成功检查的后半句(「日志显示全是读」)根本无从观察。已接上 `browser_command` 落盘,这也是 §5 那份可读审计快照的原料。

第 3 项(`restoreSession` 不再覆盖历史 system prompt)已完成:恢复路径改为**保留会话自己存下的 system**,只在历史里没有时才用当前的兜底。原逻辑用新 prompt 重放旧历史,模型读到的规则和它当初依据的规则不是同一份。

**里程碑达成。** → tag `m2-perception`

### Step 3 — 闸门 + 卡片 `DONE`(2026-07-28)

**成功检查(一句话):** 跑一个写操作,卡片显示动作和目标,批准后执行,审计记录 before/after 与批准决定。

**结果:跑到了。** 真实浏览器 + 真实模型,写动词命中 → spinner 停 → 卡片 → 人按 `y` → 执行 → 审计落盘。

**原计划说「依赖 Q1」,这条判断是错的,已作废。** 闸门骨架(凭据类型、卡片格式、审批流)不含任何领域判断,用 example.com 就能验收。Q1 真正卡住的是 Step 5 的分母,以及「哪些写操作要升级成重确认」这一档细分 —— 前者是 Step 5 的前置,后者现在统一走 `confirm`,等任务集出来再分档。**不要为了等 Q1 而空转。**

产出:

| 文件 | 作用 |
|---|---|
| `gate/credential.ts` | `ApprovalCredential`:branded type,构造函数只在本模块内。签发即绑定目标身份 + 页面摘要 + before/after,用一次即废 |
| `gate/confirmation.ts` | 卡片渲染 + 读答案。**不自建 stdin reader**,接受注入的 `AskFn` |
| `gate/gate.ts` | 探查 → 卡片 → 批准 → `channel.write(argv, credential)`。拒绝时返回给模型的是一句人话,不是状态码 |

`channel.write()` 校验并消费凭据;`kernel/loop.ts` 把 `write_needs_approval` 路由到闸门,并从凭据里取 before/after 写审计。

**§5 第一层(让违规不可表达)在这一步落地:** 「绕过闸门执行写操作」不是被运行时拦住,是**类型上写不出来** —— `channel.write` 要一个 `ApprovalCredential`,而它的构造函数不出 `gate/` 模块。三个原本要写的单元测试变成 0 个。

**过程中修掉的三个体感问题(用户实跑发现):**
1. **敲的 `y` 看不见,但回车能生效** —— `askConfirmation` 自建了 `readline.createInterface(process.stdin)`,而 CLI 已经把 stdin 设成 raw 模式并挂了常驻 keypress 监听。两个读者抢同一个流:按键被 raw 分发器吃掉,readline 只收到换行。改成走 `cli.ask` → `RawInput.readInline`,和主输入框同一个分发器
2. **第一次写操作后 CLI 整个卡死** —— 同一个根因的下半段:`rl.close()` 把 stdin 恢复成非 raw 并 pause,此后输入框再也收不到按键。现在没有第二个 reader,stdin 状态始终由 `RawInput` 独占
3. **spinner 压在卡片上** —— 卡片绘制前调 `cli.stopSpinner()`,问题成为屏幕上最后一行

**顺带修掉一个会击沉整轮的 bug:** `getPageDigest` 原来调 `channel.probe([])`,空 argv 在 `execChannel` 里直接 throw,异常冒到 `runTurn` 的 catch 会把已经批准的那一轮判成 `error`。改成 `probe(['get','url'])` 并用 try/catch 兜住 —— 页面摘要是审计元数据,不是安全检查,读不到不该击沉一个用户已经批准的写操作。

**一处语义改动:** 去掉了 60 秒自动取消。用户被问的是关于自己账号的问题,一个替他们回答的计时器只会答错。Ctrl+C 仍是取消,空回车仍是不批准 —— fail-closed 没变,变的是「谁来回答」。

**未做,滚到后面:**
- 浏览器里高亮目标元素(原计划第 3 项)。卡片已能说清动作和目标,高亮是体验增量,不是闸门正确性的一部分
- 打字纠正回到循环(原计划第 3 项)。现在拒绝后模型收到一句人话并自行决定下一步,已经能继续;结构化纠正等真实任务里出现「反复点错」再做
- 写操作分档(`confirm` vs 重确认)。依赖 Q1,现在统一 `confirm`
- 轨迹 fixture 的录制与回放。Step 3 原计划里写「产出格式」,但录制器本身属于 Step 4 的闭环产物,那时再定
- 不变量清单已在 Step 1 落成 `doc/INVARIANTS.md`(15 条),本步未改动

**里程碑达成(以 example.com 而非真实价格验收,理由见上)。** → tag `m3-gate`

### Step 4 — 闭环 + 归因 `DONE`(2026-07-28)

**成功检查(一句话):** 故意制造四类失败,每类都被正确归因到 perception / location / execution / intent,模型收到对应的 nextStep 文字。

**结果:跑到了。** 用本地 fixture 页面(`fixtures/pages/failure-modes.html`,四个陷阱字段)真人交互确认:

- readonly 字段 → fill 清空值 → 归因 `intent`("页面变化与批准不符,停下来问用户")
- 被透明遮罩盖住的按钮 → click 报 not interactable → 归因 `execution`("先处理遮挡物")
- 坏 ref `@e99` → 归因 `location`("重新 snapshot 取新 ref")
- 正常字段 → 归因 `ok`,验证通过

**四类全对,没有误报也没有瞎重试。**

产出:

| 文件 | 作用 |
|---|---|
| `gate/readback.ts` | 写操作执行前后各读一次目标字段值。只对 value-setting 动词(fill/type/select/clear);click/press 不可验证,返回 `attempted: false` |
| `kernel/judge.ts` | 四分类 + `judge(command, result, claim, readback)` → `Verdict`。**exit 非零先按 stderr 措辞归类(location / perception / execution),exit 为零再比 readback 与批准值**:等于批准值 → ok,等于原值 → execution(命令被接受但忽略),两者都不等 → intent。19 个 table-driven samples |
| `kernel/judge.samples.ts` | 19 行输入/期望 + checker。CLAUDE.md 允许的两个样例文件之一,标 (observed) 的行是真实 agent-browser 输出 |
| `kernel/loop.ts` | verdict 经 `renderVerdict()` 附在 tool result 后面给模型;intent 失败额外走 `ui.onNotice` 直接告诉用户。审计 status 由 verdict 决定:页面否证的写记 `failed` 而非 `executed` |
| `fixtures/pages/failure-modes.html` | 四陷阱页面,可稳定复现所有失败类型 |

验证路径是 gate 发起的内部 probe,走 `perception.value()` 而非 `channel.read`,所以审计能分辨「模型主动读」和「我们核查」。

**未做,且不做(用户已确认):** 循环层面根据类型自动重规划(原计划第 2 项)。现在是把 verdict 和一段 nextStep 文字交给模型,由它决定下一步 —— 比如 location 失败会建议重新 snapshot,但循环不替模型选新 ref,因为它不知道该用哪个。这一档属于「模型自行判断就够了」的决策,强行自动化反而会猜错。

**Perception 从死代码变活代码:** Step 2 建了五个方法从没调过,循环都是直接 `channel.read`。现在 gate 的 readback 和 page-digest 路径都走 `perception.value()` / `perception.currentUrl()`,所以存在唯一一个知道「怎么问页面」的地方。同时 value() 改用 `channel.probe`(内部核查)而非 `channel.read`(模型发起),审计能区分两者。

**旧内核整体进 `legacy/`(原计划第 3 项)已在 Step 1 清场时完成。**

**里程碑达成(用 fixture 页面验收;真实站点等 Q1 定了之后在 Step 5 跑)。** → tag `m4-loop`

### Step 5 — 沉淀 `未做,顺延`
事后 skill:「要记住吗」→ 自动沉淀 → 下次更快。用户永不写 YAML。可从 `legacy/authoring/` 回收候选生成 + target review 的高亮/纠正交互。

**随本文档一起封存时未开工。** 判断:四层架构已闭合,沉淀是在闭合结构之上的产品增量,不是重启的收尾条件 —— 继续挂在一份「重启计划」里只会让这份文档永远退不了休。它连同下面这几条滚进重启后的常规 `dev-loop`:

- 事后 skill 沉淀(原 Step 5)
- 浏览器里高亮目标元素(Step 3 滚出)
- 结构化打字纠正回到循环(Step 3 滚出;权限档位那次已把 corrections 接回模型,剩下的是结构化)
- 轨迹 fixture 的录制器与回放 runner(`CLAUDE.md` 已标明未建成)
- 任务集 runner + Q1 的 15–20 条任务(原 Step 5「量」,已在本文档收尾前并入此列)

---

## 9. 进度记录

| 日期 | 步骤 | 结果 |
|---|---|---|
| 2026-07-27 | 讨论 + 本文档 | 理念 / 形态 / 架构 / 流程 / 测试 / 内核取舍 六项已定;Q1、Q2 未定 |
| 2026-07-27 | Step 0 立地基 | 新增 `PRODUCT.md`(168 行)、重写 `CLAUDE.md`(120→约 140 行)、新增 `dev-loop` + `guard-change` 两个 skill、四个旧流程 skill 移入 `.claude/skills/_archived/`。冷读验证通过 |
| 2026-07-27 | Step 1 清场 | `src/` 12,975→5,980 行,`legacy/` 收 11,790 行,typecheck 绿。新增 `doc/INVARIANTS.md`(15 条,素材来自旧测试与 `gate.test.ts.disabled`)。`doc/` 30.8k 行归档进 `doc/archive/pre_restart/`。`package.json` 改名 sellgent。`npm start` 暂不可用(Step 2 恢复) |
| 2026-07-27 | Step 2 通道 + 感知 | 单通道(argv 数组,`shell: false`)+ 读写动词两表 + 未分类拒绝;三个感知能力(结构/读内容/等条件);循环 + CLI· 骨架恢复,`npm start` 可用。**真实浏览器 + 真实模型跑通纯读任务**,审计 4 条记录全为 read、零 gate。`restoreSession` 不再覆盖历史 system prompt。修正自己的分类错误:导航归读(原归写导致纯读任务不可达)。Q2 定案:发布版已带 profile 复用与 CDP attach,fork 不留,submodule + 4 脚本 + 104 MB exe 维护面删除 |
| 2026-07-28 | Step 3 闸门 + 卡片 | 一次性批准凭据(branded type,构造函数不出 `gate/` → **绕过闸门在类型上写不出来**,§5 第一层落地,3 个单元测试变 0 个);确认卡片 + `channel.write` 校验并消费凭据 + 审计记 before/after。**真实浏览器跑通写操作全程。** 用户实跑发现三个体感问题并修掉,同一根因:`askConfirmation` 自建 readline 与 CLI 的 raw-mode stdin 抢流 → 按键无回显、`rl.close()` 后 CLI 永久卡死;改为注入 `cli.ask`。顺带修 `probe([])` 空 argv throw 会击沉已批准那一轮。去掉 60 秒自动取消(替用户回答只会答错;Ctrl+C / 空回车仍是 fail-closed)。**修正原计划的一条判断:Step 3 不依赖 Q1** —— 三分法是结构判断,Q1 只决定写操作内部分档。滚到后面:元素高亮、结构化纠正、写操作分档、轨迹录制器 |
| 2026-07-28 | Step 4 闭环 + 归因 | 写操作执行前后各读一次目标值(`gate/readback.ts`),三输入(exit / readback / stderr)→ 四分类 verdict(`kernel/judge.ts` + `judge.samples.ts`,19 行样例)。**真人交互确认四类全对**:readonly 字段被 fill 清空 → `intent`;透明遮罩下的按钮 → `execution`;坏 ref → `location`;正常字段 → `ok`。intent 那句明确告诉模型不要自行修复。新增 `fixtures/pages/failure-modes.html` 稳定复现四类。**Perception 从死代码变活代码**:Step 2 建的五个方法从没调过,现在 gate 的 readback / page-digest 走 `perception.value()`,且改用 `channel.probe`(内部核查)而非 `channel.read`(模型发起),审计可区分。顺带修 `binary.ts` 的 DEP0190 启动警告(`execFileSync` + `shell:true` → `execSync` 固定字面量;shell 本身是必需的,`npm.cmd` 直接 spawn 会 ENOENT)。**按类型自动重规划不做**(用户确认):verdict + nextStep 交模型判断已足够,循环替模型选新 ref 只会猜错 |
| 2026-07-28 | Step 4 之后(计划外) | **权限档位 + 敏感度二轴**(`cad2f3e`)。`verbs.ts` 只答「改不改东西」,不够支撑「别再问我改价格」;新增 `gate/sensitivity.ts` 沿三条轴(付款 / 删除 / 凭据·验证码 / 会话身份)判 ordinary vs sensitive,中英双语词表,37 条 samples —— 失败模式和动词分类器同一类:把 `Pay now` 判成 ordinary,在 `accept-writes` 档就会无人过问地跑掉。三档权限 `default / accept-writes / full-access`,拼错回落到 default(**朝「问」失败,不朝「跑」失败**),放宽档位本身要确认,`full-access` 全程黄色警示。`decide()` 在签发凭据之前把(档位 × 敏感度)映射成(问不问、多强),凭据带上 approvalMode / permissionLevel / sensitivity,审计读凭据而不重新推导。顺带把模型原先用散文提前问的那句挪进卡片的 purpose 行 —— 一次改动少一次问 |
| 2026-07-28 | 封存 | Step 0–4 全部 DONE,本文档退休进 `doc/archive/`,执行入口交回 `PRODUCT.md` + `CLAUDE.md`。Step 5 沉淀与四项滚出事项转入常规 `dev-loop`(见 Step 5 节)。Q1 未定,现在只卡通过率数字,不卡代码 |

