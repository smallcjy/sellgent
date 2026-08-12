# 纠正记忆：技术实现

commit `9c531f1` feat(memory): remember user corrections across sessions

落点：`src/memory/`（新建）、`src/gate/gate.ts`、`src/kernel/loop.ts`、`src/config/config.ts`、`src/index.ts`。

---

## 问题

用户在确认卡片上打字纠正了智能体的提案。这条纠正被用了一次——作为当前指令反馈给模型——然后随会话结束丢失。下次相同类型的任务，同样的话要再说一遍。

这是从演示工具到生产工具最近的一步：不是让它做得更快，而是让它不再要求用户反复教同一件事。

---

## 信号的来源

卡片纠正是系统里信噪比最高的事件。用户主动打字覆盖一个具体提案，说明：

1. 他们知道应该是什么（否则不会纠正，会直接取消）
2. 他们认为这个规则会再次适用（否则说一下就够了，不需要记住）

相比之下，整段对话摘要、操作成功/失败信号、页面观察 —— 这些信噪比更低，处理成本更高。

---

## 研究依据

| 发现 | 来源 | 结论 |
|---|---|---|
| 检索是主要失败点（11–46%），利用率失败只有 4–8% | Diagnosing Retrieval vs. Utilization (2603.02473) | 写入策略不是瓶颈，检索是。现在先不做 embedding |
| 原始块 > LLM 提取 > LLM 摘要（77.9 vs 72.2 vs 70.1） | 同上 | 蒸馏要保留具体值，不要只保留规则 |
| 脚本 + 轨迹一起最强；纯脚本泛化更好 | Memp (2508.06433) | 记忆要携带足够的"原话"，不要过度抽象 |
| 最好的系统判断记忆是否过期的准确率只有 55.2% | STALE (2605.06527) | 过期检查必须由代码做，不能委托给模型 |
| WebVoyager 上 47% → 61%（+14 点），步数持平或下降 | WebCoach (2511.12997) | 记忆在真实浏览器任务上的收益量级 |

---

## 实测基线（修复前/后）

**会话 A**（教阶段，两种情况都一样）：
- 指令："打开 W3Schools 表单页，把 First name 字段改成 Ryan"
- 卡片纠正："不对，要用完整法定姓名 Ryan Cai，不能只用名"
- 结果：模型当场接受，完成任务（9 轮，5 卡）

**会话 B**（测试阶段，欠规格指令，新会话）：

| | 记忆关（改动前） | 记忆开（改动后） |
|---|---|---|
| 指令 | "帮我把名字字段填成我的名字" | 同 |
| 结果 | 停下来问："你的名字是什么？" | 直接填 Ryan / Cai |
| 轮次 | 3 | 6 |
| 卡片数 | 0 | 2 |
| 任务完成 | 否 | **是** |

卡片数 0→2，因为任务实际完成了。每次写操作仍然经过确认卡。**这正是设计目标：决定的路径缩短了，确认没有减少。**

---

## 架构

三条持久化路径完全独立，互不干扰：

```
sessions/*.jsonl     → 对话历史（上下文恢复用）
logs/operations.jsonl → 写操作审计（法证留痕）
memory/memories.jsonl → 跨会话记忆（本文的对象）

裁剪 memory 绝不会碰 audit log。
```

---

## 文件结构

```
src/memory/
├── memoryStore.ts       接口定义（边界）
├── jsonlMemoryStore.ts  JSONL 实现
├── distill.ts           蒸馏：一条纠正 → 一条记忆（或拒绝）
├── inject.ts            渲染：记忆列表 → prompt 段落
├── port.ts              Kernel 使用的窄接口
├── retrievalController.ts 检索计划、召回、裁定与归因
└── memoryService.ts     组合检索、存储、蒸馏与页面感知
```

接口与实现分离的原因和 `SessionStore` 相同：换成 SQLite 或远程服务只改实现，循环和 CLI 不动。

---

## 数据模型

```typescript
interface MemoryEntry {
  id: string;              // 稳定 id，供用户删除（/memory forget <id>）
  kind: 'site_knowledge'   // origin 级，跨账号共享
       | 'working_strategy'; // origin+account 级，账号隔离
  origin: string;          // e.g. "https://admin.shopify.com"
  account?: string;        // Chrome profile 路径（site_knowledge 无此字段）
  text: string;            // 对智能体的指令，含具体值
  trigger?: string;        // 被纠正时卡片上写的是什么（帮助理解上下文）
  learnedAt: string;       // ISO 时间戳
  timesSeen: number;       // 去重折叠计数
}
```

`account` 用 Chrome profile 路径，是因为这是浏览器实际用来决定「以谁的身份登录」的键。两个 profile = 两个账号，哪怕 origin 相同。

---

## 作用域规则

作用域由 `kind` 决定，在存入时固定，不在取用时推导。

| kind | 召回条件 |
|---|---|
| `site_knowledge` | origin 匹配即召回（账号无关） |
| `working_strategy` | origin + account 都匹配才召回 |

**默认取窄。** 分类不确定 → `working_strategy`。一条偏好被错分成 `site_knowledge` 会应用到另一个账号，而那里可能恰好相反；错分成 `working_strategy` 只是不跨账号共享，代价低得多。

**自动晋级。** 同一条策略在同一 origin 的第二个账号下又被教了一次，说明它不是账号特有的，晋级为 `site_knowledge`，不创建重复条目。

---

## 存储约定（jsonlMemoryStore.ts）

和 `JsonlSessionStore` 一致：

- **写入 append-only**，除删除外不整体重写
- **去重折叠**：`normalize(text)` 相同（trim + toLowerCase）→ 不新增条目，`timesSeen++`，更新 `learnedAt`
- **逐行容错**：读取时坏行跳过，不整体失败
- **删除是唯一的整体重写**：用户要求这条记忆消失，append-only 的墓碑行是不够的

召回上限默认 8 条（`DEFAULT_RECALL_LIMIT`）。Memp 的实验结论是「召回太多会变差」——精度随数量先升后降，所以有上限。现在语料太小，调参无意义；等第五期有足够语料再量。

---

## 蒸馏（distill.ts）

一次 LLM 调用，输入：
- 智能体提案（卡片 `purpose`，用户实际读到的那句话）
- 用户纠正（原话）

输出 JSON：
- `{ "keep": true, "kind": "...", "text": "..." }` — 保留
- `{ "keep": false, "reason": "..." }` — 丢弃

**拒绝优先。** 以下情况都拒绝，不猜测：
- 纠正只是指向当前页面另一个目标（"不是那个，是旁边那个"）—— 不可泛化
- 修正一次性值（"不是 5999，是 5499"）—— 这是任务数据，不是规则
- 是一个问题
- 模型无法到达
- 输出无法解析
- 需要存储凭证才能表达

**保留具体值。** Memp 的经验：过度抽象的规则留下一个没有答案的问题。"使用完整法定姓名"没有名字，智能体还是要问。正确的格式："使用完整法定姓名 'Ryan Cai'，不能只用名。" 具体值是让记忆可执行的东西。

**fire-and-forget。** 蒸馏是一次异步 LLM 调用，不阻塞当前任务。用户纠正了卡片，模型已经收到纠正作为指令继续执行；蒸馏是后台的书面记录。关闭时 `memory.drain()` 等待未完成的蒸馏，确保最后一条纠正不丢。

---

## 注入（inject.ts + kernel/loop.ts）

**什么时候注入：** round > 1。Round 1 通常是导航，浏览器还没有落到目标页面，此时没有 origin，召回不到有意义的内容。

**怎么注入：** 每轮都注入（不是只注入一次）。

这是一个需要运行才能发现的 bug：`viewForLlm` 每轮返回一个新的数组，所以任何 push 只存活一次 LLM 调用。第一版是"只注入一次"——结果是注入发生在 round 2，但模型的 fill 决策在 round 4，notes 早就不在 view 里了。

**放在哪里：** 放在 system prompt 之后（`view.splice(1, 0, ...)`），而不是追加到末尾。

这也是运行才发现的：追加到末尾意味着 notes 是 context 里"最早"的东西，被后面几百行的对话历史压着，模型读到它时已经不那么有权重了。放到 system prompt 之后，它是 standing instruction，不是历史文本。

**不写入会话历史。** `viewForLlm` 返回的是用于 LLM 的临时视图，`full` 不受影响。这很重要：记忆是派生状态，把它写入 `full` 会在下次 `restore` 时被当作对话历史回放给自己，越积越多。

**注入失败不致命：** `recall` 内部用 try/catch 吞掉所有错误，返回空字符串。记忆是加速剂，不是依赖——没有记忆的任务跑法和改动前完全一样。

---

## 闸门改动（gate.ts）

增加一个 `onCorrection` 回调，在 `result.decision !== 'approved'` 且存在 `result.correction` 时触发：

```typescript
onCorrection?: (correction: string, proposed: string) => void;
```

`proposed` 是卡片上写的那句 `purpose`——用户实际读到的句子，不是底层的 argv。这是 trigger 字段要记住的内容，也是 distiller prompt 里"智能体提案"的来源。

闸门**不拥有记忆**。它签发批准凭据，如果它同时拥有记忆存储，这两件事就混在一起，审计可追溯性变差。回调让闸门报告它观察到的事，由装配层（`index.ts`）决定谁来监听。

---

## 装配（index.ts）

```
MemoryService（memoryService.ts）
  ↳ JsonlMemoryStore   记忆的持久化
  ↳ Perception         拿当前页面 URL（确定 origin）
  ↳ LlmClient          蒸馏调用

Gate.onCorrection → memory.observeCorrection(correction, proposed)
Kernel.deps.memory = memory
shutdown: await memory.drain()
```

`account` 用的是 Chrome profile **路径**（和 `Channel` 的 `profile` 参数相同）。将来 `/memory` UI 里要把它规范化为配置文件名，路径在终端里不好读。

---

## 已知问题和刻意推迟的事

**已知问题：**

- `account` 是文件路径字符串，在 CLI 展示时难看。下一次改动（第二期 UI）里规范化。

**刻意推迟（理由在 `doc/decisions/cross-session-memory.md`）：**

- 路线记忆（地标、路径）：需要代码级的过期检查，设计比纠正复杂；第三期
- Embedding + rerank：一条记忆的语料调参是在对噪声过拟合；第五期
- 失败反向更新：需要先有路线记忆作为被更新的对象；第四期
- `/memory` 用户界面：`forget()` 实现了，CLI 入口还没接；第二期

**没有做单元测试的理由：**

CLAUDE.md 的测试策略是"使违规不可表达"或"录真实轨迹做回放"。记忆的核心路径是：纠正发生 → 蒸馏 → 存入 → 下次召回 → 注入 prompt → 模型行为改变。这条路径的最终断言是任务结果，不是函数返回值——所以验证用的是真实浏览器跑一遍，不是 mock 测试。

存储的 JSONL 读写、scope 过滤、去重折叠、删除，用一个独立脚本（`tmp-scope.ts`，已删除）快速验了，不需要留下来作为常设测试文件。

---

## 调试

读记忆文件：

```bash
cat memory/memories.jsonl | node -e "
const lines = require('fs').readFileSync('/dev/stdin','utf8').trim().split('\n');
lines.forEach((l,i) => { const o=JSON.parse(l); console.log(i+1, o.kind, o.origin.replace('https://',''), '|', o.text); });
"
```

直接删除：

```bash
# 目前通过 forget(id) 方法，CLI 入口第二期接入
node -e "
const {JsonlMemoryStore} = await import('./src/memory/jsonlMemoryStore.js');
const s = new JsonlMemoryStore('memory/memories.jsonl');
console.log(await s.all());
" --input-type=module
```

关闭记忆（测试对比用）：在 `index.ts` 装配时注释掉 `memory` 字段，或在测试脚本里用 `NO_MEMORY=1` 环境变量跳过（参见 `tmp-baseline.ts` 里的 `process.env.NO_MEMORY` 开关，已删除）。
