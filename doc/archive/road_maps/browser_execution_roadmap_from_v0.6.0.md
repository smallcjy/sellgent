# 浏览器执行机制版本路线(v0.6.0 → v0.6.4)

> 状态:草稿(讨论已收敛,待评审)
> 最后更新:2026-07-24
> 范围:**将产品的执行机制从"调平台开放 API"切换到"用 agent-browser 驱动真实浏览器操作卖家后台",首个目标平台速卖通卖家后台。做完后:卖家用自然语言说"把这批货上到速卖通",agent 理解意图、编排多步操作(读商品信息、算价、填发布表单、配物流、提交),整个过程发生在一个卖家可见的真实浏览器窗口(速卖通卖家后台已登录),每一步都可被卖家实时观测。高风险写操作(改价、发布)仍经 gate 确认、由确定性代码执行,护城河模块(gate / confirm / rollback / trace)结构不动。验证:① `ProductStore` 契约能否优雅吸收"浏览器+会话"这种与 API 截然不同的第三种执行机制;② 护城河模块在浏览器执行层下能否结构不变还照样工作(这是"做 approach B 不是 A"的检验);③ 浏览器作执行机制能否真实绕开速卖通的资质墙+覆盖 API 盲区,同时不滑成脚本(原则 6 三维度仍立得住)。**
> 依据:`CLAUDE.md` 原则 1(误操作防护不可妥协)、原则 2(LLM 做大脑不做手)、原则 5(单平台打透,护城河是自研契约+注册表)、原则 6(agent 是编排整合不是脚本);人机协同理念;`ProductStore` 契约冻结 @v0.3.0(v0.5.1 破冻扩展 `create`);`build_vs_reuse_boundary.md`(复用 CLI 工具、不引重框架);`deferred_features.md` #46(多平台)、#48(OAuth 续期)。

## 0. 这份路线在解决什么

### 0.1 触发:执行机制 pivot——从 API 墙到浏览器工作台

**2026-07-23 路线清空重审后的大转向**。触发:速卖通等跨境电商平台的 API 路线遇四重墙——① ISV 资质申请是官僚闸门、根本拿不到或拿得极慢;② 很多后台操作(某些上下架/营销/后台设置)平台压根没开放对应 API;③ 开发/联调复杂度高(GraphQL / 真实凭证 / dev store);④ 即使 API 能调通,运营效果可能不达标(数据不准、动作不生效)。这四个坑里,前两条是**结构性的墙**(再投人力也翻不过去),后两条是成本。用"更高但可付的开发成本"去换"两堵翻不过去的墙",是合理交易。

同时,浏览器作执行机制天然解锁了**人机协同可观测工作台**:上品这种多步流程,每一步浏览器动作(定位元素、填字段、点按钮、页面跳转)都发生在用户可见的真实浏览器窗口,卖家能实时看到 agent 在后台"干什么",遇到意外(验证码、布局变化)可随时接手处理再交回 agent 继续——这是 API 黑盒执行给不了的透明度与掌控感,直接支撑产品核心理念(人机协同,解放重复性工作)。

### 0.2 为什么现在做、为什么是这个方向

**前置条件已满足**:内核冻结 @v0.1.0,`ProductStore` 契约冻结 @v0.3.0(v0.5.1 破冻扩展 `create`),Shopify / Mock 双实现验证了契约能罩住 GraphQL(API)与内存(无网络)两种异构协议。现在接第三种——**浏览器+会话**,这是与前两者截然不同的第三种执行机制(有状态、session 管理、DOM 读写),正好是压力测契约"够不够干"的最强异构实现。若契约能优雅吸收(小扩展即可),反证护城河设计立得住;若需推倒重写,也是现在就该发现的裂缝。

**补的是平台适配层+执行机制这一层**(`CLAUDE.md` 概念分层)。内核(循环 / gate / confirm / rollback / trace)已冻结、领域层(商品域 @v0.3.1、订单域 @v0.3.2、模板 @v0.3.3~v0.4.0、上品+供应商域 @v0.5.1)已建,现在是**换手**——把执行层从"调 API"换成"开浏览器",同时验证"换手不换脑"(护城河模块结构不动)。速卖通是第一个真正需要浏览器的平台(Shopify API 够用,不需要浏览器),选它作首发目标正是因为它有真实的 API 墙场景。

### 0.3 立身自检:本路线的护城河点与原则 6 三维度

**护城河点**(值得单开版本、靠前排):

1. **`ProductStore` 契约的会话生命周期扩展**(v0.6.0)——不可逆的契约签名改动,一旦定了后面全依赖。
2. **gate 在浏览器执行层下仍能工作**(v0.6.2)——硬门能拿到结构化 `current` 读、能算跌幅;确认预览能显示语义化内容;硬门后置改写不被绕过。这是"仍在做 approach B"的核心检验,也是原则 1(误操作防护不可妥协)在浏览器场景的落地。
3. **读写分轴的工具注册表重组**(v0.6.2)——LLM 在读/导航侧可直用浏览器原语工具,写侧只暴露领域意图;agent-browser 的原子命令藏在 `ProductStore` 实现之下。这是原则 2(LLM 做大脑不做手)在浏览器场景的落地,也是"不滑成 approach A"的结构保证。
4. **浏览器会话管理+rollback**(v0.6.3)——登录流程、session 持久化、过期处理、验证码策略,这是"真实可用"的闸门;rollback 逆向写能被翻译成浏览器操作,这是问责链路守不守得住。

**原则 6 三维度在浏览器场景下仍立得住,且维度③被强化**:

- **① 输入多变/非结构化** ✅:卖家说"把 SKU-123 降到 9.9 美元""这批货库存各加 50",输入是自然语言、多变的,LLM 负责翻译成结构化意图。**浏览器不改变这一点**——输入仍然是自然语言、非结构化,LLM 仍然做翻译。
- **② 任务空间开放+操作会组合** ✅:agent 接管的是"理解意图→编排工具→整合结果",**浏览器不改变这一点**——agent 仍然动态编排既有工具,只是工具的执行层从 API 变成浏览器。交付形态仍是"自然语言说要做什么→agent 编排完成",不是"一键上品脚本"。
- **③ 操作高风险/不可逆** ✅ **且被浏览器强化**:改价、改库存、上架商品都是真金白银的不可逆写操作,这些操作仍经 gate 确认、硬门兜底。**且浏览器天然强化了这一维度**:卖家能实时看到 agent 在后台干什么(可观测工作台),出错时能立刻接手,这比 API 黑盒执行的可控性更强。

### 0.4 贯穿全线的定档

**定档一:读写分轴工具暴露边界**(已经用户确认,护城河档)。读/导航工具(agent-browser 的 `snapshot` / `find` / `read`)直接暴露给 LLM;写工具(agent-browser 的 `click` / `fill` / `type`)藏在 `ProductStore` 实现之下,LLM 只见领域意图工具(`set_price` / `set_stock` / `create` 等)。纪律:每版实现时,浏览器写原语绝不出现在工具注册表的 LLM 可见面;读/导航工具标 `kind: read`,写工具标 `kind: write` 走确认门。

**定档二:`ProductStore` 契约会话层形态**(已经用户确认,护城河档)。新增可选方法 `close?(): Promise<void>` / `ensureSession?(): Promise<void>`,不新建独立 `BrowserSession` 抽象层;config 承载 browser/session 字段(如 `profilePath` / `sessionFile`)。纪律:遵循契约变更规则 ②(可选方法扩展,不破坏已有实现);已有 7+1 个方法签名 git diff 为零。

**定档三:agent-browser 交互形态**(邻近档)。AliExpressAdapter 使用 agent-browser 的 persistent session 模式(`--session <name> --restore`),不每次重启浏览器;session 名由 config 注入。纪律:每版实现时,浏览器实例在 adapter 首次调用时启动、在 `close()` 时关闭,中间所有操作复用同一 session。

**定档四:浏览器 `current` 读的失败安全**(邻近档)。`current` 读失败(DOM 元素定位超时、解析失败、页面未加载完)→ 按 fail-closed 当"查不到"处理 → gate 触发敏感档、强制人工确认,绝不猜测或用脏值。纪律:AliExpressAdapter 的 `get` 实现,解析失败返回 `null`(由上层转为失败安全反馈);gate 的 `isSensitive` 判定中,`current` 为 `null` 触发敏感。

**定档五:速卖通 UI 变更应对策略**(通货档)。v0.6.4 之前只做"能定位就执行、定位失败抛错提示用户",不做自动适配 / fallback 选择器策略;v0.6.4 加厚时按真实遇到的脆断频率评估是否需要多套选择器,默认不提前投入。纪律:平台适配实现细节,不为"对抗速卖通 UI 变更"展开成独立护城河能力。

---

## 1. 路线总览

| 版本 | 主攻 | 核心交付(一句话) | 消化的降级项 / 落实原则 |
|---|---|---|---|
| **v0.6.0** | 契约扩展 + agent-browser 接通 | `ProductStore` 契约新增 lifecycle 可选方法,agent-browser CLI 集成,Mock 实现 `close` | #46 部分(多平台:速卖通是第二个真实平台) / 原则 5(契约第三次异构验证) |
| **v0.6.1** | 速卖通浏览器适配器 MVP | AliExpressAdapter 实现 `get` / `setPrice`,通过浏览器读写速卖通商品价格 | 新能力(浏览器适配器首发) |
| **v0.6.2** | gate + 读写分轴工具面验证 | gate 硬门/确认预览在浏览器下工作,读写分轴工具面重组,OperationLog 留痕 | 原则 1+2 在浏览器下的落地验证 |
| **v0.6.3** | 会话管理硬化 + rollback | 浏览器 session 全生命周期(登录/过期/验证码) + rollback 逆向写在浏览器下工作 | #48 可能部分消化(session 续期策略) |
| **v0.6.4** | 速卖通适配器加厚 + 收口 | AliExpressAdapter 覆盖多写操作(`setStock`/`adjustStock`) + 复杂读(`list`/筛选),鲁棒性硬化 | 浏览器线加厚(通货) |

依赖关系:v0.6.0 是地基(契约+工具接通),后面全依赖它;v0.6.1 是最小闭环,v0.6.2/v0.6.3 依赖它;v0.6.2/v0.6.3 并列(都依赖 v0.6.1,但彼此不依赖);v0.6.4 依赖前四版全部完成。**先建地基(v0.6.0)→ 最小闭环(v0.6.1)→ 护城河验证+真实可用并行(v0.6.2/v0.6.3)→ 加厚收口(v0.6.4)。**

> 节奏对标:v0.0.x 逐层加厚→v0.1.0 收口冻结,v0.2.x Shopify 适配→v0.3.0 契约冻结,本路线同构——v0.6.0~v0.6.3 逐能力验证→v0.6.4 收口。

> **明确不在本路线内**:① Shopify 浏览器适配器(Shopify API 够用,不需要浏览器);② 浏览器 UI 可观测面板(进度条/操作回放/多标签页管理,可观测性靠"用户直接看真实浏览器窗口");③ agent-browser 的 `chat` 模式(永不碰,违反 approach B);④ 复杂商品生命周期(`create` / 删除 / 上下架 / 复杂属性,仍在 #53 待消化,本路线不扩展商品域深度);⑤ 订单/物流/供应商域的浏览器化(本路线只做商品域 ProductStore);⑥ 多平台并行路由(本路线只做速卖通单平台,#46 的"多店铺并行"部分仍待消化)。

---

## 2. 各版本开发内容

### v0.6.0 — 契约扩展 + agent-browser 接通(地基)

**目标**:浏览器执行层的契约边界与基础通路能不能立起来。验证 `ProductStore` 契约能否优雅吸收"浏览器+会话"这种有状态执行机制(小扩展 vs 推倒重写),以及 agent-browser CLI 工具能否被集成为确定性执行器(哑库,不是自主 agent 框架)。

开发内容:
- `ProductStore` 契约新增可选方法 `close?(): Promise<void>` / `ensureSession?(): Promise<void>`(遵循变更规则 ②,已有 7+1 个方法签名 git diff 为零)。
- Config 扩展承载 browser/session 字段(如 `browser.engine`、`browser.profilePath`、`browser.sessionFile`)。
- agent-browser CLI 集成:能调通 `open` / `snapshot` / `click` / `fill` / `eval` / `close`,拿到 `--json` 输出并解析。
- Mock 实现 `close`(空操作,向后兼容验证);Shopify 实现 `close`(空操作,API 平台无 browser session)。
- 冒烟:本地用 agent-browser 打开速卖通卖家后台(复用已登录 Chrome profile)、拿一次 snapshot、关闭,验证基础通路。

退出标准:当且仅当以下全部成立算完成:
1. `ProductStore` 契约 JSDoc 更新,`close?` / `ensureSession?` 签名落地,契约测试结构保证已有实现不破坏。
2. agent-browser 能被 shell out 调用,`--json` 输出能被解析成结构化数据。
3. Mock / Shopify 实现 `close` 通过编译与单测(空操作即可)。
4. 冒烟:agent-browser 能打开速卖通、拿 snapshot(含元素 ref)、关闭,session 文件被持久化。

> 注:本版只做"能调通",不实现任何真实商品读写;不对 Mock/Shopify 做浏览器实现(它们是 API 平台);agent-browser 的 `chat` 模式永不碰(列入工具选型黑名单,写进边界文档)。

### v0.6.1 — 速卖通浏览器适配器 MVP(最小读写闭环)

**目标**:浏览器适配器能不能把一个结构化意图(`setPrice`)翻译成浏览器操作序列并真实落地。验证"确定性适配器开浏览器、LLM 只吐结构化参数"这条 approach B 的核心路径在速卖通场景下走得通。

开发内容:
- 新建 `src/platform/aliexpress/AliExpressAdapter.ts` 实现 `ProductStore`(仅实现 `get` / `setPrice`,其余方法抛 `Error('Not implemented')`)。
- `get`:通过 agent-browser `snapshot` + `find` 定位商品页价格元素,解析 DOM 返回 `Product{id, title, price}`(最小字段集)。
- `setPrice`:导航到商品编辑页、定位价格输入框(`click` / `fill` / `type`)、提交(`click` 保存按钮)、等待确认、读回验证(再调一次 `get`)。
- Session 管理最小形态:复用已登录 Chrome profile(通过 agent-browser `--profile` 或 `--connect` 导入),session 过期抛 `Error('Session expired')`(不自动续期)。
- Config 新增 `aliexpress` section(shop URL、profile path)。
- `src/index.ts` 装配工厂新增 `aliexpress` 分支(按 config 二选一造 MockProductStore / ShopifyAdapter / AliExpressAdapter)。

退出标准:当且仅当以下全部成立算完成:
1. CLI 说"把速卖通商品 <ID> 价格改到 <价格>",agent 通过 LLM 理解意图、生成 `setPrice` 工具调用、AliExpressAdapter 翻译成浏览器操作序列、速卖通后台实际改了、读回验证成功。
2. `get` 能从速卖通商品页 DOM 解析出 `{id, title, price}`,解析失败返回 `null`(触发 fail-closed)。
3. Session 复用已登录 Chrome,session 过期能检测并抛错提示用户。
4. 单测:Mock fixture 验证 `AliExpressAdapter` 的 snapshot 解析逻辑;冒烟:**速卖通测试店铺**跑通一次完整改价,录制真实 snapshot 并脱敏固化为回归 fixture。

> 注:本版只求"能改一个商品的价格"最小闭环,不覆盖 `setStock` / `list` / 多页面导航;不处理验证码/2FA(遇到就抛错提示人工处理);页面定位策略只做"能定位就执行、定位失败抛错",不做 fallback 选择器;session 过期只报错、不自动续期(留 v0.6.3)。速卖通后台 DOM 结构与选择器策略的具体形态待冒烟期核实,不凭文档猜测。**测试环境 = 速卖通测试店铺(非线上),操作不影响真实业务**(用户 2026-07-24 调研确认可申请)。

### v0.6.2 — gate + 读写分轴工具面验证(护城河检验)

**目标**:护城河模块(gate / confirm / OperationLog)在浏览器执行层下,能不能结构不变还照样工作。验证"换手不换脑"——执行机制从 API 变成浏览器,但 gate 的硬门 / 确认预览 / 问责链路仍按原有逻辑运转,证明仍在做 approach B。

开发内容:
- Gate 在浏览器下的验证:
  - `isSensitive` 的 `current` 读从 AliExpressAdapter 的 `get` 拿(DOM 解析结果),解析失败(`null`)触发 fail-closed 敏感档。
  - 硬门算降价跌幅:`(current.price - newPrice) / current.price > threshold` 触发硬门,强制人工确认。
  - 确认预览显示语义化内容:"Product <ID>: $<current> → $<new> (-<跌幅>%)",而非"即将执行 click(ref-xxx)"。
- 读写分轴工具面重组(落实定档一):
  - 新增三个只读工具:`browser_snapshot`(调 agent-browser `snapshot`)、`browser_find`(调 `find`)、`browser_read`(调 `read`/`eval`),标 `kind: read`,直接暴露给 LLM。
  - 写工具(`set_price` / `set_stock`)保持不变,LLM 只见领域意图,浏览器原语(`click` / `fill`)藏在 AliExpressAdapter 实现之下、绝不出现在工具注册表。
- OperationLog 在浏览器下留痕:
  - `before` / `after` 从 AliExpressAdapter 的 `get` 读回(DOM 解析的 `Product`),记入 `OperationLog` 的 `context` 字段。
  - `kind: write` 的浏览器操作(如 `setPrice`)经完整 gate 链路:`loadCurrent` → `isSensitive` → confirm 预览 → 执行 → 记 OperationLog。

退出标准:当且仅当以下全部成立算完成:
1. 改价超阈值(如降幅 > 30%)触发硬门,确认预览显示"SKU-X: $20 → $9.90 (-50.5%, exceeds red line)",人工确认后才执行。
2. `current` 读失败(DOM 解析超时/失败)触发 fail-closed 敏感档,强制人工确认。
3. OperationLog 记录 `before: {id, title, price: 20}` / `after: {id, title, price: 9.90}`,audit 文本可追溯"谁改了哪个商品的价格、从多少到多少"。
4. LLM 可直接调用 `browser_snapshot` / `browser_find` / `browser_read`(如"给我速卖通首页的 snapshot"),但调不到 `browser_click` / `browser_fill`(工具注册表里不存在这两个写原语)。
5. 单测:Mock fixture 验证 gate 的 `isSensitive` / 硬门算跌幅逻辑;冒烟:真实速卖通账号触发一次硬门、确认预览显示正确、OperationLog 留痕。

> 注:本版不改 `gate.ts` / `confirm/` / `operationLog.ts` 的核心逻辑(结构不变是目标),只验证它们在浏览器执行层下仍按设计工作;不实现 rollback(留 v0.6.3);`browser_snapshot` 等只读工具只做最小包装(直接 shell out agent-browser,解析 JSON),不做复杂错误恢复。

### v0.6.3 — 会话管理硬化 + rollback(真实可用闸门)

**目标**:浏览器 session 的全生命周期(登录、过期、rollback)能不能真实可用。验证"从 MVP 能跑通"硬化成"真实运营场景能用"——session 过期能检测并处理、初次登录流程能走通、rollback 逆向写能被翻译成浏览器操作。

开发内容:
- Session 管理完整形态:
  - `ensureSession`:检查 session 是否有效(通过 agent-browser `eval` 执行一段 JS 判断登录态,如检查 DOM 里是否有登出按钮),无效则抛 `Error('Session expired, please re-login')`。
  - 初次登录流程:若 `--profile` 指向的 Chrome profile 未登录速卖通,AliExpressAdapter 在首次调用时导航到登录页、等待人工登录(阻塞 + 轮询检查登录态)、登录成功后持久化 session。
  - 验证码 / 2FA 策略:遇到验证码弹窗,adapter 检测到后阻塞并提示用户"请在浏览器窗口手动完成验证码",轮询检查验证码是否通过,通过后继续执行。
- Rollback 在浏览器下工作:
  - `rollback.ts` 调用 `store.isReversible(entry)` 判定可逆性(AliExpressAdapter 的 `isReversible` 对 `setPrice` / `setStock` 返回 `true`)。
  - 逆向写:`setPrice` 的逆向 = 再调一次 `setPrice(id, entry.context.before.price)`,翻译成浏览器操作序列执行。
  - Rollback 操作经单独确认(非自动执行),OperationLog 记 `kind: rollback`。

退出标准:当且仅当以下全部成立算完成:
1. Session 过期能被 `ensureSession` 检测到,抛错提示用户重新登录(不自动重试写操作)。
2. 初次登录流程:Chrome profile 未登录时,adapter 导航到登录页、阻塞等待人工登录、登录成功后 session 被持久化,下次启动复用。
3. 遇到验证码 / 2FA,adapter 检测到并提示"请在浏览器窗口手动完成验证码",人工处理后 adapter 继续执行(不因验证码中断整个流程)。
4. Rollback:`setPrice(id, 20 → 10)` 执行后,rollback 能把价格改回 20(再调一次 `setPrice(id, 20)` 通过浏览器执行),OperationLog 记 rollback 条目。
5. 冒烟:真实速卖通账号走通 session 过期检测、初次登录、验证码处理、rollback 完整链路。

> 注:本版不做 OAuth token 续期(#48 部分消化,速卖通的 session 是 cookie-based,不是 OAuth token);验证码策略只做"检测+阻塞+人工处理",不做自动识别/自动过验证码(那是另一条独立技术线,不在本路线内);rollback 只做"调逆向写",不做"撤销浏览器操作序列回放"(太复杂且不可靠)。

### v0.6.4 — 速卖通适配器加厚 + 收口

**目标**:速卖通浏览器适配器的覆盖面(多个写操作 + 复杂读)与鲁棒性,能不能支撑真实运营场景。前四版把架构骨架与护城河验证都跑通了,最后一版是"加厚到够用"——体力活(通货),但体量大。

开发内容:
- 覆盖更多写操作:
  - `setStock`:导航到库存管理页、定位库存输入框、填写提交、读回验证。
  - `adjustStock`:先 `get` 读 `currentStock`,再 `setStock(currentStock + delta)`。
  - 验证 `create` 能否在速卖通场景下工作(若速卖通后台支持新建商品,实现之;若不支持,显式注记"速卖通不支持浏览器新建商品,`create` 抛 `Error('Not supported')`")。
- 复杂读:
  - `list`:分页拉取商品列表(导航到商品管理页、逐页 `snapshot` 解析商品 ID/标题/价格列表、拼接返回)。
  - 筛选支持(若速卖通后台有筛选框,通过 `fill` 填筛选条件、点搜索、解析结果)。
- 鲁棒性硬化:
  - 页面加载失败重试(导航超时、页面空白,重试最多 3 次,仍失败抛错)。
  - 元素定位失败降级(主选择器失败,尝试 fallback 选择器;都失败抛错提示"速卖通 UI 可能变更,请报告此问题")。
  - 网络分区恢复(浏览器操作中途断网,adapter 检测到后等待网络恢复、重新 `ensureSession`、重试当前操作一次)。
- 浏览器线回归基线:录制 fixture(真实速卖通交互的 snapshot / 响应 JSON)+ 桩驱动适配器逻辑,覆盖 `get` / `setPrice` / `setStock` / `list` 主路径。

退出标准:当且仅当以下全部成立算完成:
1. AliExpressAdapter 实现 `get` / `setPrice` / `setStock` / `adjustStock` / `list`,Mock 测试全绿,冒烟跑通真实速卖通账号。
2. `list` 能拉取速卖通商品列表(至少 10 个商品,分页自动处理),筛选能工作(按标题关键词筛选)。
3. 鲁棒性:页面加载失败重试 3 次、元素定位失败有 fallback 选择器、网络断开能恢复并重试。
4. 回归基线:录制 fixture 覆盖主路径(R-01 读单品、R-02 改价、R-03 改库存、R-04 拉列表),桩驱动测试全绿。
5. 浏览器线文档:`doc/specs/notes/aliexpress_browser_adapter_notes.md` 记录速卖通后台 DOM 结构、选择器策略、已知脆断点、fallback 策略。

> 注:本版不做"覆盖速卖通全后台"(营销活动、物流模板、客服等页面不碰),只做商品域(`ProductStore` 契约范围内);不做 `create` 的完整实现(若速卖通后台不支持浏览器新建商品,显式注记并抛错);回归基线只覆盖主路径,不穷举长尾错误码(那是端到端硬化,不在本路线收口标准内)。速卖通后台的实际 DOM 结构、选择器稳定性、fallback 策略可行性,待冒烟期核实后调整实现,不提前猜测。

---

## 3. 关键决策

### 3.1 为什么契约用可选方法扩展,而非新建独立 BrowserSession 抽象层

**结论**:新增 `close?` / `ensureSession?` 可选方法,不新建独立 `BrowserSession` 接口。

**依据**:① 小扩展符合契约变更规则 ②(可选方法,不破坏已有实现);② "session"概念在 API 平台也有(token 过期),不是浏览器特有,没必要单独拆抽象层;③ 新建独立抽象层会让契约变厚,且 API 平台的 session 管理(token 续期)也需要类似抽象,会重复。已经用户确认(护城河档横切决策)。

### 3.2 为什么先做速卖通而非继续深化 Shopify

**结论**:v0.6.x 首个浏览器平台是速卖通,Shopify 不做浏览器适配器。

**依据**:① Shopify API 本身够用(GraphQL 完整、dev store 可用),不需要浏览器——为它做浏览器适配是解决不存在的问题;② 速卖通是真实 API 墙场景(ISV 资质难拿、后台操作未开放 API),浏览器路子的价值在它身上才真实成立;③ 原则 5"单平台打透"——先把速卖通浏览器适配器打透、验证浏览器化架构,再考虑其他 API 墙平台,不为"覆盖多平台"而平摊。

### 3.3 为什么 gate 在浏览器下的验证单独占一版(v0.6.2)

**结论**:v0.6.2 单独验证 gate + 读写分轴工具面,不并入 v0.6.1 MVP 或 v0.6.3 会话管理。

**依据**:① Gate 是护城河核心(原则 1 误操作防护不可妥协),验证"gate 在浏览器下结构不变还能工作"是证明"仍在做 approach B"的关键命题,值得单独占版本靠前排;② v0.6.1 MVP 只求"能跑通",还不足以触发 gate 的完整链路(硬门、确认预览、OperationLog),v0.6.2 补全这条链路;③ 读写分轴工具面重组(定档一)是护城河档决策落地,需要在真实浏览器场景下验证,不能只在设计层面拍板。护城河优先原则(步骤 2)。

### 3.4 为什么 v0.6.2/v0.6.3 并列而非串行

**结论**:v0.6.2(gate 验证)和 v0.6.3(会话管理+rollback)依赖关系是并列(都依赖 v0.6.1,但彼此不依赖),可并行推进或任选顺序。

**依据**:① v0.6.2 验证的是"护城河模块在浏览器下结构不变",v0.6.3 做的是"会话全生命周期硬化",两者职责不交叉;② v0.6.2 需要的 session 能力只是 v0.6.1 的"复用已登录 Chrome"即够,不依赖 v0.6.3 的 session 过期检测/初次登录;③ v0.6.3 的 rollback 需要 v0.6.1 的写能力(setPrice),但不强依赖 v0.6.2 的 gate(rollback 自己有确认门)。并列而非串行,给实现排期留弹性。

---

## 4. 与边界文档不变量的对应(自检)

| 边界不变量 | 本路线如何守住 |
|---|---|
| **循环 / 契约 / 管控自研,不引重框架** | agent-browser 作为哑执行器 CLI 工具被复用(呼应"包 CLI"档),不引其 `chat` 模式(自主 agent 框架);AliExpressAdapter 是确定性适配器自研,LLM 只吐结构化参数;内核循环 / gate / confirm / rollback / trace 零改动(结构不变是检验)。 |
| **写通路唯一、误操作防护不可绕过** | 定档一(读写分轴):写原语(`click`/`fill`)藏在 ProductStore 之下,LLM 不可见;写工具(`set_price`)标 `kind: write` 走 gate;定档四(失败安全):current 读失败触发 fail-closed 敏感档,硬门算跌幅的前提条件不削弱。 |
| **平台适配层「抽象自研、实现复用」** | `ProductStore` 契约自研(v0.6.0 小扩展,遵循变更规则);AliExpressAdapter 实现自研(确定性翻译浏览器操作序列);agent-browser CLI 工具复用(Vercel Labs 开源,按"包 CLI"档)。 |
| **LLM 做大脑不做手** | 定档一落地:LLM 理解意图、生成结构化意图工具调用(`set_price`),AliExpressAdapter 确定性代码翻译成浏览器操作序列(`click`/`fill`/`type`),LLM 永不直接决定"点哪个按钮"。读/导航侧 LLM 可灵活用浏览器原语(`snapshot`/`find`),但写侧必须结构化意图过 gate。 |
| **单平台打透再扩展** | 本路线只做速卖通单平台浏览器适配器,不为"多平台并行"展开;v0.6.0~v0.6.4 把速卖通浏览器适配器从 MVP → 护城河验证 → 真实可用 → 加厚收口,打透一个再接下一个(沿用原则 5)。 |
| **不提前造 / 安全降级须可区分** | v0.6.0~v0.6.3 只做"验证架构立得住"的最小能力,不为"将来可能要"预造(`create` 若速卖通不支持就显式注记);定档四(失败安全):current 读失败(`null`)与成功(`Product`)可区分,不猜测脏值,呼应 [[safe-degrade-must-be-distinguishable]]。 |
| **agent 是编排整合不是脚本(原则 6 三维度)** | 步骤 2 自检:三维度全成立且维度③被浏览器强化——① 输入仍是自然语言多变,LLM 翻译;② agent 仍动态编排工具(读/算价/改价多步组合),交付形态仍是"自然语言说要做什么→agent 编排完成";③ 写操作仍经 gate 确认,且浏览器可观测工作台强化可控性与人机协同。 |

---

## 5. 降级总账对照(本路线消化 / 新增)

对照 `deferred_features.md`,本路线预期消化与新增:

- **预期消化**:
  - **#46 部分消化 @v0.6.0**(多平台:速卖通是继 Shopify / Mock 之后的第二个真实平台,第三种异构执行机制)。"多店铺并行"部分仍待消化。
  - **#48 可能部分消化 @v0.6.3**(OAuth 续期:速卖通的 session 是 cookie-based,不是 OAuth token,但 session 过期检测/重新登录策略是同类问题的浏览器版,算部分消化;真正的 OAuth refresh token 机制留多平台/ISV 资质阶段)。
  - **落实原则 5**(单平台打透,护城河是自研契约+注册表):本路线用速卖通浏览器适配器(第三种异构实现)反向验证 `ProductStore` 契约够不够"干"(v0.6.0 压力测契约)。

- **预期新增降级项**(各版需求规格 §4.7 写明、回填总账):
  - **浏览器 UI 可观测面板**(进度条/操作回放/多标签页管理)—(v0.6.0 降级,留待未定):可观测性靠"用户直接看真实浏览器窗口",不单独做 UI 层;若未来需要专门面板再评估。
  - **agent-browser `chat` 模式**(v0.6.0 降级,原则上不做):违反 approach B,列入工具选型黑名单,写进边界文档。
  - **自动识别/自动过验证码**(v0.6.3 降级,留待未定):验证码策略只做"检测+阻塞+人工处理",自动识别验证码是另一条独立技术线(CV/OCR/打码平台),不在本路线内。
  - **浏览器操作序列回放式 rollback**(v0.6.3 降级,留待未定):rollback 只做"调逆向写"(再调一次 `setPrice` 翻译成浏览器操作),不做"录制操作序列+倒放"(太复杂且不可靠)。
  - **速卖通全后台覆盖**(营销/物流/客服等页面,v0.6.4 降级,留待未定):本路线只做商品域(`ProductStore` 契约范围),其他后台页面不碰。

> 各版进入实现前,按既有范式写「需求规格」时同步把该版 §4.7 降级项回填到 `deferred_features.md` 总账(沿用 version-spec-writer 约定)。

---

## 6. 节奏与可调整说明

- **粒度可调**:v0.6.2/v0.6.3 并列,实践中可按人力/优先级任选顺序或并行推进;v0.6.4 加厚的覆盖面(setStock / list / 鲁棒性)可按真实遇到的需求弹性收窄——若 setPrice 已够支撑某个真实运营场景,v0.6.4 可暂缓或只做部分。
  
- **每版独立可发布**:v0.6.0 做完能切回 Mock/Shopify(契约扩展向后兼容);v0.6.1 做完速卖通能改价、其他平台仍用 API;v0.6.2 做完 gate 在浏览器下工作、不影响 API 平台;v0.6.3 做完会话管理可用、v0.6.2 的 gate 已验证;v0.6.4 加厚不阻塞前四版。

- **收口可弹性**:v0.6.4 是加厚收口(通货),其覆盖面(setStock / adjustStock / list / 鲁棒性)可按真实运营需求弹性调整——若只需改价能力,v0.6.1~v0.6.3 做完即可暂停本线;若需要完整商品管理(改库存/拉列表),再做 v0.6.4。收口标准不强求"速卖通浏览器适配器与 Shopify API 适配器功能对等",只求"支撑真实运营场景够用"。

> 各版进入实现前,按既有范式产出对应的「需求规格」(`doc/specs/version_specs/`) 与「实现计划」(`doc/arch&plan/`)。涉及 agent 内核架构决策的选型用 `arch-reference-mining` skill 做源码级调研;平台协议形态事实(速卖通后台 DOM 结构/选择器策略)用 `api-doc-browser` 在动笔期核实,真实响应/DOM 形态待冒烟期录制固化为 fixture。

---

<!--END-->

