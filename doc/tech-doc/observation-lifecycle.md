# 观察的生命周期:按对象折叠过期页面快照

commit: `b8ad63e` feat(kernel): observation lifecycle — collapse superseded page snapshots

落点:`src/session/session.ts`(`collapseSupersededObservations`、`observationKey`、`viewForLlm`)、`src/session/observationKey.samples.ts`。

对应 `PRODUCT.md` 自研清单第 1 项「感知的渐进披露 —— 有限上下文里怎么表达复杂页面」的**跨轮次那一半**。`perception/perception.ts` 解决的是单次读取时的分层披露(结构 → 按需展开);这份文档解决的是同一个页面被反复观察之后,历史里那些旧版本怎么办。

---

## 现象

这个产品的 tool result **就是页面本身**。别人的次要问题在这里是主要问题:

| 场景 | 单条 tool result |
|---|---|
| example.com 的 `snapshot` | 854 字符 |
| fixture 里模拟的商品后台 | 10,000 字符 |

实测基线(修复前,`fixtures/test-context-lifecycle.ts`,五轮各 snapshot 同一页面):

```
messages in view: 16   turns: 5
tool results in view: 5          ← 五份完整快照全在
estimated tokens: 12,531
```

五轮就是 12.5k tokens,而其中四份是同一个页面的过期版本。

## 根因:失效是按对象发生的,淘汰是按时间发生的

真正的问题不是 token 数,是 **`@eN` ref 的失效语义**。

ref 由浏览器 CLI 在每次 snapshot 时分配,是 session 全局的。所以**一份旧 snapshot 在新 snapshot 到达的那一刻,它的 ref 就全死了** —— 与浏览器有没有换页无关(换了页的旧快照更没用)。

把五份都发给模型,等于给它四份带死 ref 的地图,而它没有任何线索判断哪份还有效。这是 `kernel/judge.ts` 里 `location` 那一类失败(「看到了但点错」)的来源之一 —— 模型照着第 3 轮的 `@e5` 去点,那个 ref 现在指向别的东西,或者什么都不指。

而原来的 `viewForLlm`(`session.ts`,滑动窗口)按**时间**淘汰:从最近回合往早保留,超预算就丢最旧的整回合。两件事错位:

- 淘汰单元是「回合」,一个回合里 3KB 的快照和一句「订单号是 A1234」一起走
- 丢最旧的回合,可能丢掉唯一一次读到订单号的观察,**同时留着三份过期快照**
- 预算内就完全不动手 —— 12.5k 塞得进 50k 预算,于是四份死 ref 原样发出去

## 为什么常规方案都不够

| 方案 | 为什么不行 |
|---|---|
| 滑动窗口(改动前的实现) | 按时间淘汰,而失效按对象发生。见上 |
| 结构化摘要(summarization) | **摘要丢结构**。「第 3 轮看过商品页」保住了语义,但页面的 ref 没了,模型无法继续操作那个页面。另外要额外一次 LLM 调用 |
| 向量检索(RAG) | 检索的是**语义相关性**,而 agent 需要的是**时序正确性**。检索「商品 12345」会召回第 3 轮,但那轮的 ref 已经失效,召回等于召回一份废图 |

## 设计:身份取「产生它的命令」,不取 URL

核心判断一句话:**同一观察对象的旧版本,在新版本到达时折叠成一行索引。**

### 身份怎么定

`observationKey(argv)` = verb + 第二个词 + 目标,**flag 一律忽略**。

```
snapshot            → "snapshot"
snapshot -i         → "snapshot"          ← 同一身份
get text @e5        → "get text @e5"
get text @e9        → "get text @e9"      ← 不同目标 = 不同对象
get url             → undefined           ← 不参与折叠
click @e5           → undefined           ← 写,永不折叠
```

flag 忽略是有意的:`snapshot -i`(结构层,带 ref)和 `snapshot`(全量树)是同一页面的两种披露层,后者到达时前者的 ref 同样已经失效。把它们当成两个对象,就会留下一份带死 ref 的快照。

### 为什么不用 URL

URL 是第一直觉,但它要求 Session 里维护一个「浏览器现在在哪」的游标,而**一次 click 可以在没有任何 navigate argv 的情况下换页**,那个游标注定会错。

更根本的是它不必要:ref 失效与是否换页无关。于是身份可以从 `full` 里**已有的 `tool_calls` 纯函数推出**,收益是三条:

- 零新增持久化字段(session 文件格式不变)
- 零额外探查(不需要为了打标识多读一次 URL)
- **恢复路径免费正确**(从盘上读回来的历史,身份重新推一遍就有,`test-context-lifecycle.ts` 里专门验了这条)

### 什么折叠,什么不折叠

只折叠**页面渲染类的读**,且超过大小阈值:

```ts
COLLAPSIBLE_SHAPES = [snapshot, read, diff snapshot, get text, get html, get value]
COLLAPSE_MIN_CHARS = 400
```

不折叠的三类,各有理由:

- **写操作的结果** —— 那是历史事实(批准了什么、验证到什么),不是页面的一个版本。折叠它等于销毁审计线索
- **小而确定的读**(`get url`、`is visible`)—— 折叠省不下什么,却把一个事实换成一句「已被取代」
- **argv 取不到 / 不认识的命令** —— 朝「保留」失败,不朝「丢弃」失败

### 折叠后留下什么

```
[superseded observation: `snapshot` — 854 chars, re-observed later in this session
 (round 1). Its element refs are no longer valid; use the latest observation instead.]
```

约 200 字符。它不是删除,是**降级成索引**:模型读到它知道「那轮观察过、但已过期」,于是不会拿旧 ref 去点。这句话本身就是在防 `location` 失败。

### 两级顺序是承重的

`viewForLlm` 现在是两级,顺序不能反:

```
1. 折叠过期观察(生命周期)—— 无条件执行,不看预算
2. 按预算淘汰回合(兜底)—— 折叠完还超预算,才开始丢最旧的整回合
```

第 1 级**不看预算**,因为它首先是**正确性**修复而不是省 token 的手段:带死 ref 的旧快照即便塞得进预算,也不该发给模型。

反过来的顺序会先把可能仍有用的事实丢掉,再去压根本不该留的过期快照。

## 修复后的实测

### fixture(接近真实商品后台的量级)

```
                        改动前      改动后
tool results in view      5          5        ← 条数不变,协议合法性不受影响
  完整快照                5          1
  索引行                  0          4
estimated tokens        12,531     2,717      ← 压缩 78%
turns evicted            false      false     ← 五个回合全在,什么都没丢
```

七条检查全过,包括:最后一份留全文、第 1 轮读到的 `Product ID` 仍在视图里、`full` 历史未被 mutate、恢复的会话折叠结果一致、不同目标不互相折叠、重复的写不折叠、`snapshot -i` 与 `snapshot` 共享身份、折叠不够时仍会退回按预算淘汰。

### 真实浏览器(`fixtures/verify-real-session.ts` 读真实 session 文件)

任务:`Open example.com and snapshot the page. Reload and snapshot again.`

```
Commands the model sent:
  open https://example.com               (not collapsible)
  snapshot                               key="snapshot"
  reload                                 (not collapsible)
  snapshot                               key="snapshot"

Tool results on disk:   4  (sizes: 32, 854, 20, 398)
Collapsed in the view:  1
Chars sent to model:    1307  (was 1993 uncollapsed)

PASS  full history untouched — the session file still holds every snapshot in full
PASS  collapsed 1, expected 1 (one per repeat of the same observation key)
```

分类在真实 argv 上是对的:两次 `snapshot` 同身份 → 折叠一次;`open` / `reload` 是事实 → 不折叠。

**诚实的一句:** example.com 的快照只有 854 字符,所以真实场景这一跑的绝对收益很小(1993→1307)。它验的是「折叠在真实 argv、真实尺寸、真实回合形状上会触发」,不是收益量级。收益量级看 fixture 的 10k 字符快照 —— 那才是商品后台的实际尺寸。

## 不变量:折叠只作用于视图

`session.ts` 原有的两条不变量都没被破:

1. **裁剪只作用于发往 LLM 的视图,`viewForLlm` 绝不 mutate `full`** —— `collapseSupersededObservations` 是纯函数,`map` 出新数组。session 文件里永远是完整快照,审计和回放都读得到原样
2. **tool_call 与其结果永不拆散** —— 折叠只改 `role: 'tool'` 消息的 `content`,消息条数和 `tool_call_id` 全部不变

## 静默失败与对策

`observationKey` 的失败模式和 `channel/verbs.ts` 的写动词分类器同一类,**都是静默的**:

- 该折叠的判成不折叠 → 死 ref 继续发给模型
- 不该折叠的判成折叠 → 丢掉一个事实

所以按 `CLAUDE.md` 的显式例外留一份表驱动样例:`src/session/observationKey.samples.ts`,26 条,一列 argv 一列期望 key。跑法:

```
npx tsx src/session/observationKey.samples.ts             # 26 passed, 0 failed
npx tsx fixtures/test-context-lifecycle.ts                # 七条行为检查
npx tsx fixtures/verify-real-session.ts [session.jsonl]    # 读真实 session 复核
```

## 已知损失,以及为什么可接受

折叠掉的是**同一观察在更新版本里已经重新给出**的那部分。

真实的损失只有一种:页面在两次观察之间变了,而那个**旧值本身**重要。这个值不在这里保存 —— 它在三个更该保存它的地方,而那三样都不参与折叠:

- 批准凭据的 `before` / `after`(`gate/credential.ts`)
- 审计日志(`logging/operationLog.ts`)
- assistant 自己写下的那句话(「我看到价格是 5999」)

也就是说:**需要历史值的场景,历史值由专门记它的地方记着;不需要历史值的场景,留着四份死 ref 只有害处。**

## 没做的

- **折叠比例没有上限**。一条身份被观察 50 次就有 49 条索引行,索引行本身开始占地方。真实任务里没见过这个形状,见到再说
- **索引行不带内容摘要**。它只说「过期了、别用它的 ref」,不说「那轮读到价格是 5999」。带摘要要么额外调一次模型,要么写一个页面解析器 —— 前者贵,后者是 `perception` 的活,不是这一层的
- **`collapsed` 计数没有暴露给用户**。`LlmView` 返回了它,`kernel/loop.ts` 目前只取 `view`。等有了「上下文用了多少」的展示位再接
