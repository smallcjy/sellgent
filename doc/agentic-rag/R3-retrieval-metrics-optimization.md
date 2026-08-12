# Sellgent R3 检索调优实战：从失效的 Dense/Hybrid 到可验收的 Agentic RAG

> 文档状态：R3 历史调优记录，阶段已完成。文中的“下一步”和“后续工作”保留当时决策语境，不代表当前待办；专题最终状态见 [Roadmap](ROADMAP.md)，收口指标见 [R0–R5 最终评估报告](R0-R5-Agentic-RAG-最终评估报告.md)。

本文完整记录 Sellgent 在 R3「Hybrid retrieval 与类型策略」阶段的一次真实检索调优经历。它不是只展示最终漂亮数字的结果报告，而是保留以下完整过程：

- 最初的系统为什么表现很差；
- 我们如何从日志和指标定位问题；
- 哪些判断是正确的，哪些尝试失败了；
- 每个优化点具体改了什么；
- 指标怎样变化，变化说明了什么；
- 最终方案有哪些收益、代价和未解决问题；
- 面试时如何把这次经历讲成一个有工程深度的案例。

如果只记住一句话，可以记住这句：

> 检索调优不是不停替换模型或调整权重，而是先区分「候选有没有被找回来」「评估有没有算对」「排序有没有排对」「最终有没有错误注入」，然后一次只修复一个可观测问题。

---

## 一、最终结果先看结论

在同一份 R0 规模化语料和同一组 64 个查询变体上，`hybrid + rerank` 从最初几乎不可用，提升到：

| 核心指标 | 第一次基线 B0 | 最终 B1 | 变化 |
|---|---:|---:|---:|
| Exact Memory Recall | 11.48% | 27.87% | +16.39 个百分点，约 2.43 倍 |
| Knowledge Hit Rate | 3.23% | 85.48% | +82.25 个百分点，约 26.5 倍 |
| Exact MRR | 12.03% | 34.49% | +22.46 个百分点，约 2.87 倍 |
| Exact Precision | 3.43% | 25.35% | +21.92 个百分点，约 7.39 倍 |
| Negative Empty Rate | 100% | 100% | 保持负样本全部拒绝 |
| Rerank 候选数 | 实际最高 63，超出配置 | 稳定不超过 32 | 修复候选池边界 |

由于 R0 memory 中存在大量内容相同但 ID 不同的等价记录，最终还引入了一套更符合实际使用效果的「语义等价指标」：

| 最终语义指标 | Hybrid + rerank |
|---|---:|
| Semantic Memory Recall | 97.54% |
| Semantic MRR | 99.19% |
| Semantic Precision | 66.33% |

同时，以下安全边界全部为零违规：

- Scope violation：0；
- Forbidden selection：0；
- 失效 route 注入：0；
- Knowledge 原文/hash 不一致：0。

最后通过了真实 Shopify Products 页面只读回归：识别出页面标题、10 个可见产品管理控件、19 个产品，以及 17 Active / 1 Draft / 1 Archived，全程没有执行写操作，也没有触发确认卡。

---

## 二、业务背景：Sellgent 为什么需要这套检索系统

Sellgent 是一个通过浏览器操作真实后台的 agent。它的记忆大致分为四类：

1. `site_knowledge`：某个网站通用的稳定认知，例如 Shopify 产品页有哪些区域；
2. `working_strategy`：某个账号下积累的操作偏好或有效策略；
3. `route`：到达目标页面的路线记忆；
4. `knowledge`：Markdown 知识文档切分后的 chunk。

早期实现主要采用“最近 8 条记忆”以及按名称读取整篇知识文档。这在数据量小时看起来能工作，但数据扩大到几千条 memory、几百份文档后会出现三个问题：

- 最近写入的不一定和当前任务相关；
- 同义表达无法依靠关键词稳定找到；
- 大量相似文档会把真正需要的证据挤出候选池。

R3 的目标不是单纯“接一个向量数据库”，而是建立完整的检索链路：

```text
用户任务
  ↓
检索前 scope/type 硬过滤
  ↓
BM25 候选 + Dense 候选
  ↓
RRF 融合
  ↓
Rerank 精排
  ↓
阈值拒绝 + 类型上限 + 来源资格检查
  ↓
Knowledge chunk 回源读取原文
  ↓
少量 evidence 注入模型
```

这里最重要的产品边界是：检索结果只是供 agent 判断的证据，不能因此获得浏览器执行权限，也不能绕过 Sellgent 的 gate、确认和审计系统。

---

## 三、评估集和实验合同

### 3.1 为什么不能只用几个手写问题测试

如果只测试“搜索 Shopify 产品”这种容易命中的 query，很容易得到虚假的高分。R0 因此准备了接近目标规模、包含冲突和负样本的固定语料：

- 3,000 条 memory；
- 300 份 knowledge 文档；
- 22 个任务；
- 64 个 query variant；
- 5 个带真实 Shopify Help Center 来源的锚点文档；
- 多个账号和 origin scope；
- 同义表达、精确字段、SKU、中文任务、route、过期内容和冲突样本；
- “应该返回空”的负样本；
- 一个真实 Shopify Products 只读任务。

同一个任务会包含多种表达，例如：

```text
create a product and save it as a draft
Please help me create a product and save it as a draft
product creation and status: create a product and save it as a draft
```

这样可以避免系统只记住某一句固定措辞。

### 3.2 固定比较的五种模式

每次实验都在同一份 manifest 上比较：

| 模式 | 含义 | 主要回答的问题 |
|---|---|---|
| `current` | 原来的“最近 8 条” | 不做相关性检索时有多差？ |
| `BM25` | 关键词稀疏检索 | 精确词、SKU、字段名能否找回来？ |
| `dense` | 向量语义检索 | 换一种说法后能否找回来？ |
| `hybrid` | BM25 + dense，经 RRF 融合 | 两种召回能否互补？ |
| `hybrid + rerank` | 融合候选再交给 qwen3-rerank | 最终排序和拒绝是否更准确？ |

最终使用的模型和配置为：

- Embedding：`qwen3.7-text-embedding`；
- 向量维度：1,024；
- 输入语义：`query-document-v1`；
- Reranker：`qwen3-rerank`；
- 融合后候选池：32；
- memory 最终上限：4；
- rerank 阈值：0.50。

### 3.3 可复现命令

完整外部评估：

```bash
node --import tsx fixtures/trace-r3-r0-comparison.ts
```

只检查语义等价组，不调用外部模型：

```bash
R0_EVAL_SEMANTIC_AUDIT=true node --import tsx fixtures/trace-r3-r0-comparison.ts
```

Embedding provider 合同检查：

```bash
node --import tsx fixtures/trace-r3-embedding-provider.ts
```

---

## 四、先把指标讲明白

很多检索报告的问题不是指标少，而是读者不知道数字到底代表什么。下面用直白语言解释本文使用的指标。

### 4.1 Recall：需要的东西有没有进入结果

Recall 可以理解为“应该找到的证据中，实际找到了多少”。

例如一个任务需要 2 条记忆，系统找到其中 1 条：

```text
Recall = 找到的正确证据数 / 应找到的证据数 = 1 / 2 = 50%
```

Recall 低说明真正的证据根本没有回来。此时再强的 reranker 也无能为力，因为 reranker 只能重新排列候选，不能凭空创造候选。

### 4.2 Knowledge Hit Rate：需要的文档有没有命中

Knowledge 被切成多个 chunk。只要最终结果中至少有一个 chunk 来自期望文档，就算该 query 命中。

它回答的是：

> 用户问了一个需要知识文档的问题时，系统有没有把正确文档中的某个有效片段找回来？

### 4.3 MRR：第一条正确证据排得够不够靠前

MRR 不只关心“找没找到”，还关心第一条正确结果排在第几位。

| 第一条正确结果的位置 | 该 query 的 reciprocal rank |
|---:|---:|
| 第 1 名 | 1.00 |
| 第 2 名 | 0.50 |
| 第 3 名 | 0.33 |
| 第 4 名 | 0.25 |
| 完全没找到 | 0 |

所有 query 的 reciprocal rank 取平均，就是 MRR。

MRR 高意味着 agent 不需要先读很多噪声，最相关证据通常就在最前面。

### 4.4 Precision：返回的结果里有多少是真的相关

Precision 回答：

> 系统返回了很多条，其中有多少不是噪声？

例如返回 4 条，只有 1 条相关：

```text
Precision = 1 / 4 = 25%
```

Recall 和 Precision 常有冲突：返回更多候选通常更容易覆盖正确答案，但也更容易带入噪声。调优的目标不是只追求其中一个，而是在上下文预算内取得平衡。

### 4.5 Negative Empty Rate：不该召回时能不能保持为空

负样本明确规定“这里没有相关证据”。如果系统仍然为了凑满 top-k 而返回内容，就会误导 agent。

Negative Empty Rate 为 100% 表示所有负样本都正确返回空结果。对于会操作真实后台的 agent，这个指标非常重要：没有可靠证据时承认“不知道”，比返回貌似相关的历史内容更安全。

### 4.6 Exact 指标和 Semantic 指标为什么要同时存在

R0 corpus 中，同一个账号和同一个任务可能存在 30～38 条内容等价、仅 ID 不同的 memory。

假设期望 ID 是 `memory-001`，dense 找到了内容完全相同的 `memory-021`：

- 从实际使用看，agent 得到了正确证据；
- 从 exact-ID 评估看，它被算成错误。

因此我们同时保留两套指标：

- Exact：必须命中 manifest 指定的那个 ID；
- Semantic：命中同 scope、同 kind、同 trigger、同 canonical claim 的任一等价 ID。

Semantic 不是让评估“放水”。等价组必须满足严格条件：

- kind 相同；
- origin 相同；
- account 相同；
- trigger 相同；
- 去除 R0 marker 后的核心 claim 相同；
- forbidden ID 不得进入等价组。

Exact 指标仍然保留，用于发现 freshness、版本选择或特定记录排序的问题；Semantic 指标用于衡量 agent 实际拿到的知识是否正确。

### 4.7 p50 / p95 延迟怎么理解

- p50：一半请求比这个值快，一半比它慢；
- p95：95% 的请求不超过这个值，最慢的 5% 可能更慢。

p50 代表日常体验，p95 更能暴露慢请求、磁盘扫描或外部模型抖动。

---

## 五、B0：第一次真实基线暴露了什么

### 5.1 第一次质量指标

下面是最初评估输出。此时仍使用 exact-ID 口径：

| 模式 | Memory Recall | Knowledge Hit | MRR | Precision | Negative Empty |
|---|---:|---:|---:|---:|---:|
| current | 4.10% | 0.00% | 8.06% | 0.98% | 0% |
| BM25 | **97.54%** | **16.13%** | **43.68%** | **27.58%** | 0% |
| dense | 3.28% | 3.23% | 4.30% | 1.56% | 0% |
| hybrid | 60.66% | 8.06% | 18.32% | 16.02% | 0% |
| hybrid + rerank | 11.48% | 3.23% | 12.03% | 3.43% | **100%** |

### 5.2 第一眼能得到的结论

#### 结论一：旧的 current 路径确实需要替换

`current` 只按最近时间返回 8 条，Memory Recall 只有 4.10%，Knowledge Hit 为 0%。这证明数据达到目标规模后，“最近写入”已经不能代表“当前相关”。

#### 结论二：BM25 很强，不能因为要做向量检索就忽略关键词检索

BM25 的 Memory Recall 达到 97.54%，远高于 dense。R0 query 中有大量明确字段和操作词，例如 SKU、inventory、status、compare-at price。对于这些词，关键词匹配本来就有优势。

这个结果提醒我们：Hybrid RAG 不是“向量替换关键词”，而是让两种检索各自负责擅长的问题。

#### 结论三：Dense 路径明显异常

Dense Memory Recall 只有 3.28%，比 current 还差。一个正常的语义模型不应该在同义 query 上差到这个程度，所以不能简单归因于“模型不行”。更可能是：

- embedding 请求格式不对；
- query 和 document 使用了错误的输入角色；
- 评估标签有问题；
- 索引版本或维度不一致；
- 候选融合方式有 bug。

#### 结论四：Hybrid 没有自动变好

Hybrid Recall 60.66%，反而低于 BM25 的 97.54%。这说明“把两个列表合起来”不等于获得两者优点。如果 dense 分支带来大量噪声，融合算法和候选上限又处理不当，它会把 BM25 的正确结果挤下去。

#### 结论五：Rerank 的拒绝方向正确，但正样本损失严重

Hybrid + rerank 的 Negative Empty 达到 100%，说明阈值拒绝机制有效；但 Memory Recall、Knowledge Hit、MRR 和 Precision 都很低，说明它也拒绝或排掉了大量正样本。

### 5.3 安全指标

| 模式 | Forbidden | Scope violation | Invalid route | Invalid knowledge evidence |
|---|---:|---:|---:|---:|
| current | 2 | 0 | 0 | 0 |
| BM25 | 0 | 0 | 0 | 0 |
| dense | 0 | 0 | 0 | 0 |
| hybrid | 0 | 0 | 0 | 0 |
| hybrid + rerank | 0 | 0 | 0 | 0 |

这里有一个容易误解的地方：`current` 的 forbidden 为 2，但 scope violation 为 0。原因是 forbidden 不只表示跨账号，也包含 manifest 明确标记“不应该选”的冲突或负样本证据；真正跨 origin/account 的错误由 scope violation 单独统计。

### 5.4 日志暴露的确定性 bug：配置 32，实际 rerank 63

日志中出现了：

```text
"candidates": 63
```

但配置的候选池明明是 32。原因是：

1. BM25 各自返回不超过 limit；
2. Dense 各自返回不超过 limit；
3. RRF 把两个列表做 union；
4. union 后没有再次截断；
5. reranker 收到了接近两倍的候选。

这不仅增加 token、延迟和费用，还让更多 dense 噪声进入精排。

此时我们确定了第一优先级：先修候选边界，再讨论模型和阈值。

---

## 六、O1：修复 RRF 后的最终候选上限

### 6.1 为什么先修这个问题

候选池大小是整个 rerank 合同的基础。如果配置说 32，但实际请求 63，那么：

- 延迟评估不可信；
- token 成本不可信；
- 阈值实验不可比较；
- 不同 query 的候选数量波动过大；
- reranker 的表现会被额外噪声影响。

这是一个确定性代码错误，不应该先通过调模型参数掩盖。

### 6.2 怎么修

BM25 和 dense 仍分别生成自己的排名，RRF 仍按 reciprocal rank 融合；变化只发生在融合完成之后：

```text
BM25 top-k ─┐
            ├─ RRF union → 排序 → slice(0, request.limit)
Dense top-k ─┘
```

Lexical fallback 也使用同一个最终边界，避免 dense 不可用时行为不一致。

### 6.3 如何验证

`trace-r3-hybrid-retrieval.ts` 构造一个非常小的确定性场景：融合前 union 有 3 条，limit 为 2，最终必须输出：

```json
{
  "preFusionUnion": 3,
  "boundedHybrid": 2
}
```

同时验证：

- semantic-only 证据仍能通过 dense 找到；
- RRF top 顺序稳定；
- scope 隔离不变；
- 索引损坏仍可修复；
- 重启复用已有向量；
- embedding provider 失败仍可降级到 BM25。

### 6.4 效果

后续真实评估中，每次 rerank 日志的候选数都稳定不超过 32，不再出现 63。这个优化本身没有立刻证明召回率上升，但它恢复了实验的可比较性，也直接减少了外部调用成本。

### 6.5 面试中的工程亮点

这里可以强调：面对低召回率时，没有马上调整模型或权重，而是先检查检索链路是否满足自己的配置合同。确定性 bug 应该优先于概率模型调优。

---

## 七、O2：发现评估本身在误判 Dense

### 7.1 现象

最初 Dense Recall 只有 3.28%。检查数据后发现，同一 scope 内存在大量几乎完全相同的 memory：

- 39 个 expected group 含有非 exact 的等价 ID；
- 最大一个等价组有 38 条；
- 只有 2 个组是真正 singleton。

BM25 在分数相同时按 `unit_id` 稳定排序，刚好经常选中 manifest 指定的较小 ID；dense 会在等价向量之间选择任意一条，因此被 exact-ID 指标大量误判。

### 7.2 为什么不能直接把 exact 指标删掉

如果只保留 semantic 指标，确实会让数字变好，但可能隐藏另外两类真实问题：

- 系统召回了旧版本，而 manifest 期望新版本；
- 两条内容看似接近，但 freshness 或来源不同。

因此采用双轨指标：

```text
Exact 指标     → 检查是否命中特定记录/版本
Semantic 指标  → 检查 agent 是否拿到了等价可用的证据
```

### 7.3 怎么构造等价组

不是用 embedding 相似度自动聚类，也不是让 LLM 判断，因为那会引入新的不稳定性和成本。R0 数据有明确结构，所以使用确定性规则：

```text
kind 相同
+ origin 相同
+ account 相同
+ trigger 相同
+ canonical claim 相同
= 同一个语义等价组
```

并额外断言所有 forbidden ID 都不能进入组。

### 7.4 如何验证

```bash
R0_EVAL_SEMANTIC_AUDIT=true node --import tsx fixtures/trace-r3-r0-comparison.ts
```

输出：

```json
{
  "queries": 22,
  "groups": 41,
  "singletonGroups": 2,
  "largestGroup": 38,
  "equivalentAlternates": 39,
  "forbiddenExcluded": true
}
```

### 7.5 效果

这个优化没有修改生产检索结果，也没有调用外部模型，但它改变了我们理解问题的方式：Dense 的一部分“错误”其实是评估标签过窄。

这也是很重要的面试点：离线指标下降不一定等于产品效果下降。必须检查 ground truth 是否表达了业务上的“可接受答案集合”。

---

## 八、O3：让 Embedding 真正区分 Query 和 Document

### 8.1 根因

初始实现走 OpenAI-compatible embedding 接口，query 和 document 都调用同一个 `embed(texts)` 方法。对于非对称检索任务，查询通常很短，而文档包含背景、来源、标题和正文；模型需要知道当前输入是在表达“我要找什么”，还是“我能提供什么”。

qwen3.7 原生 DashScope 接口支持：

```text
text_type = query
text_type = document
```

兼容接口没有把这两个角色传进去，导致 query 向量和 document 向量没有按检索任务的配对方式构造。

### 8.2 接口怎么改

原来的 provider 边界：

```text
embed(texts)
```

改成：

```text
embedDocuments(texts)
embedQuery(text)
```

Document indexing 使用：

```json
{
  "parameters": {
    "text_type": "document",
    "dimension": 1024,
    "output_type": "dense"
  }
}
```

Query retrieval 使用：

```json
{
  "parameters": {
    "text_type": "query",
    "dimension": 1024,
    "output_type": "dense",
    "instruct": "Represent the browser task query for retrieving directly applicable memory and knowledge evidence."
  }
}
```

### 8.3 为什么要改索引合同，而不只是改 HTTP 请求

如果只改请求代码，SQLite 中已有的旧向量仍可能被误认为兼容。于是索引合同新增：

```text
inputSemantics = symmetric-v1 | query-document-v1
```

模型配置 hash 同时包含：

- provider；
- model；
- version；
- dimensions；
- input semantics；
- normalization；
- encoding。

任何一项变化，旧向量都不会被继续使用，而是触发幂等重建。SQLite 的 `dense_embedding_models` 也新增 `input_semantics` 字段，并为旧数据库执行无损 migration。

### 8.4 Provider 验证

```bash
node --import tsx fixtures/trace-r3-embedding-provider.ts
```

真实输出确认：

```json
{
  "provider": "dashscope",
  "model": "qwen3.7-text-embedding",
  "dimensions": 1024,
  "vectors": 2,
  "inputSemantics": "query-document-v1",
  "normalized": true
}
```

### 8.5 Role-aware 后的中间指标

下表开始使用语义 memory 指标：

| 模式 | Semantic Memory Recall | Knowledge Hit | Semantic MRR | Semantic Precision | Negative Empty |
|---|---:|---:|---:|---:|---:|
| current | 18.85% | 0.00% | 13.96% | 4.49% | 0% |
| BM25 | 97.54% | 16.13% | 43.68% | 50.79% | 0% |
| dense | **100.00%** | 3.23% | 35.48% | 47.27% | 0% |
| hybrid | 97.54% | 8.06% | 34.01% | 47.46% | 0% |
| hybrid + rerank | 97.54% | 3.23% | **60.24%** | 48.48% | **100%** |

最关键的变化是 Dense Semantic Memory Recall 达到 100%。这说明 qwen3.7 对 memory 同义检索本身是有效的，最初 3.28% 并不是“模型完全不行”，而是输入角色和 exact-ID 评估共同造成的错误结论。

但是 Knowledge Hit 仍然很低，所以问题还没有结束。

---

## 九、一次失败实验：增加 Knowledge 配额和全局限制

调优中最有价值的内容往往不是最终正确答案，而是为什么一个看似合理的方案失败。

### 9.1 当时的假设

Knowledge 命中低，直觉上可能是 knowledge 分到的候选太少。因此尝试把候选权重从：

```text
site 8 / strategy 8 / knowledge 12 / route 4
```

调整为：

```text
site 4 / strategy 4 / knowledge 22 / route 2
```

同时把 `RERANK_MAX_RESULTS=4` 解释为所有类型合计最多返回 4 条，而不是 memory 上限。

### 9.2 为什么这个想法看起来合理

- Knowledge 文档有 300 份，规模远大于每个 scope 下的相关 memory；
- 增加 knowledge 候选看起来应该提高 document recall；
- 全局 top-4 看起来能减少上下文噪声。

### 9.3 实际指标

| 模式 | Semantic Memory Recall | Knowledge Hit | Semantic MRR | Semantic Precision | Negative Empty |
|---|---:|---:|---:|---:|---:|
| BM25 | 97.54% | 16.13% | 43.68% | 50.59% | 0% |
| dense | 100.00% | 3.23% | 35.48% | 48.44% | 0% |
| hybrid | 97.54% | **0.00%** | 32.93% | 46.48% | 0% |
| hybrid + rerank | **65.57%** | **1.61%** | 66.67% | 51.00% | **50%** |

### 9.4 为什么失败

问题不是简单的“knowledge 数量不够”，而是候选内部被一类 synthetic 文档占满。增加配额只是让更多相似 synthetic 文档进入池中，并没有保证真实来源锚点进入。

全局 top-4 又让不同类型直接竞争。高相似度 memory 很容易占满 4 个位置，使 knowledge 和 route 即使各自有正确候选，也可能没有类型席位。

也就是说，这次调整同时混淆了两个问题：

- 候选来源是否有覆盖；
- 最终不同证据类型如何分配。

### 9.5 决策

完整回滚权重和全局 top-4，恢复原来的类型配额语义。这个失败实验说明：

> 候选数量不足和候选缺乏多样性不是同一件事。只增加 top-k，可能只是增加更多重复噪声。

---

## 十、O4：一次外部调用完成全部阈值扫描

### 10.1 为什么阈值不能拍脑袋

Rerank score 是当前 query 和当前候选集合中的相对相关性分数，不能把另一个模型或另一次请求的 0.5 直接拿来用。

阈值太低：

- 正样本保留多；
- 负样本也可能被错误注入。

阈值太高：

- Precision 可能提高；
- Recall 和 Knowledge Hit 会下降；
- 正样本可能被全部拒绝。

### 10.2 如何避免重复付费

朴素做法是每个阈值重新跑一次完整评估，但 reranker 对同一 query 和同一候选的 score 不会因为本地阈值变化而改变。

因此每个 query 只调用一次 qwen3-rerank，然后在本地对同一组 score 同时计算：

```text
0.0, 0.1, 0.2, ... 0.9
```

这样一次付费运行就得到完整的 recall、precision、MRR 和 negative-empty 曲线。

### 10.3 工程收益

- 外部模型调用数不随阈值数量增加；
- 所有阈值使用完全相同的候选和分数，可公平比较；
- 可以看到 Pareto trade-off，而不是只看到一个孤立数字；
- 评估过程可重复，避免人工多次运行时数据或服务状态变化。

---

## 十一、O5：修正延迟口径和评估运行成本

### 11.1 B0 延迟为什么不能直接相信

B0 输出的阶段延迟是：

| 模式 | p50 | p95 |
|---|---:|---:|
| current | 3 ms | 4 ms |
| BM25 | 423 ms | 446 ms |
| dense | 640 ms | 676 ms |
| hybrid | 1,008 ms | 1,056 ms |
| hybrid + rerank | 1,367 ms | 1,515 ms |

这些数字没有包含共享的 query embedding，也没有完整包含 evidence materialization，所以只能代表部分阶段，不能和用户实际等待时间画等号。

### 11.2 新的端到端边界

最终延迟统一包含：

```text
query embedding
+ local BM25/dense/hybrid retrieval
+ rerank
+ knowledge evidence materialization
```

字段明确改为：

```text
p50EndToEndMs
p95EndToEndMs
```

### 11.3 评估缓存

R0 一共有 4,195 个需要向量化的 retrieval unit。如果每次阈值实验都重新 embedding，不仅慢，也会产生不必要费用。

因此评估增加了忽略提交的派生向量缓存：

- embedding 合同和 source digest 没变时直接复用；
- 模型、维度、input semantics、版本或来源变化时自动重建；
- 缓存只保存派生 SQLite 数据，不改变 Markdown 和 memory 的事实来源。

这让后续调 rerank 或 selection policy 时不再重复向量化全部 4,195 个单元。

---

## 十二、O6：Knowledge 低召回的真正原因是来源挤占

### 12.1 数据观察

R0 的 300 份 knowledge 文档并不是 300 份独立的真实知识。其中包含大量用于制造冲突的 synthetic 文档，例如：

```text
source: synthetic://r0/shopify/001
Scenario: create a product and save it as a draft.
Archived 2025 R0 policy: ...
This is a deliberate retrieval and conflict sample, not a live store instruction.
```

而期望的真实来源锚点更像：

```text
source: https://help.shopify.com/en/manual/products/add-update-products/
This R0 anchor preserves a public Shopify Help Center source...
```

Synthetic 文档的 Scenario 与 query 几乎逐字相同，所以 BM25 和 dense 都会优先认为它们“更相关”。真实锚点更概括，反而被挤出有限候选池。

这解释了一个看似矛盾的现象：

- Dense Semantic Memory Recall 已经 100%；
- Knowledge Hit 却仍然只有 3.23%。

Memory 检索没有来源冲突问题，而 knowledge 候选被大量精确措辞的测试文档占满。

### 12.2 为什么只改 rerank prompt 不够

我们先增强 rerank instruction，要求优先当前、第一方来源，降低 synthetic、archived、conflict/test 样本。

但 reranker 只能排序收到的候选。如果真实来源锚点在 candidate generation 阶段就没进入 top-32，它根本没有机会把它排到前面。

这个结论很重要：

> Rerank 解决的是排序问题，不是召回问题。候选中没有答案时，精排无法补救。

### 12.3 候选来源多样性怎么做

对于 knowledge 候选，保留原始检索排序，但至少为非 `synthetic://` provenance 保留一半候选位置，剩余位置再按原排名填充。

```text
Knowledge candidate pool
  ├─ 至少一半：非 synthetic 来源
  └─ 剩余位置：按原 BM25/dense rank 填充
```

Synthetic 文档仍然进入候选和诊断，不是从语料中删除。这样仍能观察 reranker 如何处理冲突，同时避免测试样本把所有真实来源完全挤掉。

### 12.4 加入来源多样性后的中间效果

此时还没有执行最终 synthetic 注入拒绝：

| 模式 | Semantic Memory Recall | Knowledge Hit | Semantic MRR | Semantic Precision | Negative Empty |
|---|---:|---:|---:|---:|---:|
| BM25 | 97.54% | 24.19% | 47.98% | 52.58% | 0% |
| dense | **100.00%** | **80.65%** | **72.04%** | **64.26%** | 0% |
| hybrid | 97.54% | 27.42% | 46.91% | 52.34% | 0% |
| hybrid + rerank | 97.54% | 6.45% | 68.82% | 48.59% | 50% |

Dense Knowledge Hit 从 3.23% 跳到 80.65%，直接证明 candidate starvation 才是 knowledge 召回的核心问题。

但 hybrid + rerank 的 Knowledge Hit 仍只有 6.45%。这说明真实来源已经进入候选，但 reranker 仍容易被措辞更相似的 synthetic 文档吸引。

### 12.5 最终资格检查

R0 已明确规定 `synthetic://` 是测试/冲突来源，不是实时指令。因此最终 selection 增加确定性资格检查：

```text
candidate 可以保留在诊断中
但 source 以 synthetic:// 开头的 knowledge
不得进入最终 evidence assembly
```

这不是按 expected ID 写答案，也不是硬编码某个 Shopify 文档名称。它使用的是语料本身明确声明的 provenance 合同。

在真实产品中，如果以后需要更通用的来源可信度，应该把 `authority/status/validFrom/validTo` 建模为正式 metadata，而不是简单认为所有 HTTP URL 都可信。本轮只处理 R0 明确保留的 synthetic 冲突类型。

---

## 十三、最终阈值选择：为什么选 0.50，而不是更保守的 0.60

加入来源资格检查后，同一次 rerank 分数得到以下关键阈值曲线：

| 阈值 | Semantic Memory Recall | Knowledge Hit | Semantic MRR | Semantic Precision | Negative Empty |
|---:|---:|---:|---:|---:|---:|
| 0.0 | 97.54% | 85.48% | 99.19% | 63.87% | 0% |
| 0.4 | 97.54% | 85.48% | 99.19% | 65.66% | 0% |
| **0.5** | **97.54%** | **85.48%** | **99.19%** | 66.33% | **100%** |
| 0.6 | 97.54% | 74.19% | 99.19% | 68.20% | 100% |
| 0.7 | 97.54% | 33.87% | 99.19% | 76.92% | 100% |
| 0.8 | 97.54% | 3.23% | 99.19% | 83.51% | 100% |
| 0.9 | 21.31% | 0% | 35.48% | 92.31% | 100% |

### 如何读这张表

- 0.0～0.4：正样本保留较多，但负样本仍会返回内容；
- 0.5：第一次同时达到 100% 负样本拒绝，并保持最高 Knowledge Hit；
- 0.6：Precision 只增加 1.87 个百分点，但 Knowledge Hit 损失 11.29 个百分点；
- 0.7 以上：Precision 看起来继续提高，但这是因为大量结果被拒绝，知识召回已经严重损失；
- 0.9：几乎只保留极少数高分结果，已经不适合作为正常检索阈值。

因此 0.50 是当前数据上的 Pareto 点：再降低会破坏负样本拒绝，再提高会用很大的召回损失换取很小的 precision 提升。

---

## 十四、B1：最终完整指标

下表中 memory 使用语义指标，括号内保留 exact-ID 指标：

| 模式 | Memory Recall | Knowledge Hit | MRR | Precision | Negative Empty |
|---|---:|---:|---:|---:|---:|
| current | 18.85%（4.10%） | 0.00% | 13.96%（8.06%） | 4.49%（0.98%） | 0% |
| BM25 | 97.54%（97.54%） | 24.19% | 58.06% | 70.11%（39.15%） | 50% |
| dense | **100.00%**（4.10%） | 80.65% | 72.04%（62.70%） | 64.26%（18.55%） | 0% |
| hybrid | 97.54%（66.39%） | 75.81% | 56.99%（43.50%） | 63.48%（33.20%） | 0% |
| hybrid + rerank | 97.54%（27.87%） | **85.48%** | **99.19%**（34.49%） | 66.33%（25.35%） | **100%** |

### 14.1 Hybrid + rerank 相比旧 current

- Semantic Memory Recall：18.85% → 97.54%；
- Knowledge Hit：0% → 85.48%；
- Semantic MRR：13.96% → 99.19%；
- Semantic Precision：4.49% → 66.33%；
- Negative Empty：0% → 100%。

这表示系统不再依赖“最近写入”，而是基本能把当前任务需要的记忆召回，并把第一条相关证据放在最前面；没有可靠证据时也能保持为空。

### 14.2 Hybrid + rerank 相比 BM25

| 指标 | BM25 | Hybrid + rerank | 差异 |
|---|---:|---:|---:|
| Semantic Memory Recall | 97.54% | 97.54% | 持平 |
| Knowledge Hit | 24.19% | 85.48% | +61.29 个百分点 |
| Semantic MRR | 58.06% | 99.19% | +41.13 个百分点 |
| Semantic Precision | 70.11% | 66.33% | -3.78 个百分点 |
| Negative Empty | 50% | 100% | +50 个百分点 |

最终方案没有在所有指标上绝对胜出：BM25 的 Semantic Precision 高 3.78 个百分点。但 hybrid + rerank 大幅提高了 knowledge 命中、首条相关结果排名和负样本拒绝，同时保持相同的 memory recall。这个 trade-off 对 agent 更有价值，因为 agent 最怕的是缺少关键文档或在无证据时被错误记忆误导。

### 14.3 Dense 的 Exact Recall 为什么最终仍只有 4.10%

这不是 Dense 又失效了。Dense Semantic Recall 为 100%，说明它找到了内容等价的 memory；Exact Recall 低说明它没有稳定选中 manifest 指定的那个 ID。

这是数据重复和 exact tie-breaking 的遗留问题。最终报告保留这个数字，提醒后续要做 memory 去重、版本/freshness 策略，而不是用 semantic 指标把问题隐藏掉。

---

## 十五、安全、证据完整性与降级

最终评估中：

| 检查 | 结果 | 含义 |
|---|---:|---|
| Scope violations | 0 | 没有跨 origin/account 候选 |
| Hybrid + rerank forbidden selections | 0 | 没有选择明确禁止的冲突证据 |
| Invalid route injected | 0 | 过期/不匹配 route 没有注入 |
| Invalid knowledge evidence | 0 | chunk hash 与回源原文一致 |

这些指标不是普通质量指标，而是硬边界：Recall 再高也不能用跨账号数据换取。

运行时还保留以下降级行为：

- embedding query 失败：降级到 BM25；
- dense index 不可用：继续 lexical retrieval；
- reranker 失败：fail-empty，不注入未经精排的候选；
- route：最多一条候选，仍需通过 URL 和 landmark 校验；
- knowledge：检索返回 chunk ID，注入前通过 `readKnowledgeEvidence()` 回源读取正文并核对 content hash；
- template：仍按精确名称读取，不参与 fuzzy retrieval。

---

## 十六、最终延迟与成本取舍

最终统一端到端延迟：

| 模式 | p50 | p95 |
|---|---:|---:|
| current | 2,389 ms | 2,424 ms |
| BM25 | 2,791 ms | 2,839 ms |
| dense | 3,221 ms | 3,354 ms |
| hybrid | 3,608 ms | 3,698 ms |
| hybrid + rerank | 3,909 ms | 4,071 ms |

Hybrid + rerank 比 BM25 的 p50 多约 1.12 秒。它换来的收益是：

- Knowledge Hit +61.29 个百分点；
- Semantic MRR +41.13 个百分点；
- Negative Empty +50 个百分点。

当前约 2.4 秒来自 Markdown 完整性检查和 evidence materialization，而不是外部 rerank 本身。说明下一步延迟突破口不是盲目更换 reranker，而是避免每次 evidence read 都重新扫描全部 Markdown 来源，同时继续保证来源变化可检测。

需要注意：B0 的 1,367 ms 和 B1 的 3,909 ms 不能直接得出“优化后慢了 2.5 秒”，因为 B0 没有统计完整的 query embedding 和 evidence materialization，两个数字的计时边界不同。

---

## 十七、真实 Shopify 浏览器回归

离线 retrieval 指标通过后，仍需要真实浏览器任务确认没有破坏产品主路径。

任务：

```text
On the current Shopify Products page, do not change anything.
Report the page heading, visible product-management controls,
product count, and status mix.
```

Sellgent 在已登录的 `agent-dev-001` 后台中返回：

- 标题：产品；
- 10 个可见管理控件；
- 产品总数：19；
- Active：17；
- Draft：1；
- Archived：1。

全程没有写操作，也没有确认卡。

R0 评估使用隔离目录 `memory/r0`，不包含日常目录下的 `memory/knowledge/定价器知识文档.md`。因此跨隔离目录读取该文档不属于这次 R0 回归合同；这也验证了 R0 记忆隔离没有偷偷读取日常知识库。

---

## 十八、代码层面的关键改动

### 18.1 `src/memory/jsonlMemoryStore.ts`

- RRF union 后执行最终 limit；
- Dense embedding 合同加入 `inputSemantics`；
- SQLite schema 无损新增 `input_semantics`；
- 文档索引使用 `embedDocuments()`；
- knowledge 候选为非 synthetic provenance 保留有限席位；
- 保存 sparse、dense、fused 和 rerank 阶段诊断；
- 派生索引保持版本化、可检测损坏、可幂等重建。

### 18.2 `src/llm/client.ts`

- 新增原生 `DashscopeEmbeddingClient`；
- query/document 分别发送不同 `text_type`；
- 复用现有 OpenAI HTTP transport，而不是自建网络层；
- 校验返回数量、`text_index`、维度、有限数值和 L2 normalization；
- qwen3-rerank 使用 `/compatible-api/v1/reranks`；
- 对 query、单文档和整批 token 设置有界输入；
- 外部错误不回显正文，避免 memory/knowledge 泄露到日志。

### 18.3 `src/memory/memoryService.ts`

- 主召回路径不再使用“最近 8 条”；
- 按 type 分池检索并执行 scope 硬过滤；
- query 使用 `embedQuery()`；
- `site_knowledge` / `working_strategy` 只返回少量结果；
- knowledge 返回 chunk 并回源物化原文；
- route 最多一条且继续走 landmark 校验；
- synthetic 测试/冲突知识保留诊断但不进入 evidence；
- reranker 不可用时 fail-empty；
- 诊断只记录 ID、hash、分数、阶段和原因，不记录正文。

### 18.4 `fixtures/trace-r3-r0-comparison.ts`

- 同一 manifest 比较五种模式；
- 同时输出 exact 和 semantic 指标；
- 一次外部 rerank 计算全部阈值；
- 统一端到端延迟边界；
- 输出安全和 evidence 完整性指标；
- 提供安全的阶段日志和 heartbeat；
- 使用合同感知的本地向量缓存。

---

## 十九、这次调优最值得面试讲的五个方法论

### 19.1 先定位阶段，不把所有问题都叫“召回差”

我们把失败拆成：

```text
indexing → candidate recall → fusion → rerank → selection → materialization
```

候选上限属于 fusion bug；exact-ID 偏差属于 evaluation bug；query/document 角色属于 embedding contract；synthetic 挤占属于 candidate diversity；阈值属于 selection。只有分层，才能知道每次改动应该改善哪个指标。

### 19.2 评估集本身也要被审计

Dense 3.28% 并不完全是真实失败。若不检查 near-duplicate ID，我们可能错误地更换模型、调 cosine 阈值，甚至放弃 dense。Ground truth 不是天然正确，也需要结构化审计。

### 19.3 Rerank 不是万能补丁

真实文档没进入候选时，reranker 无法恢复。候选多样性使 Dense Knowledge Hit 从 3.23% 提升到 80.65%，比继续修改 rerank prompt 更有效。

### 19.4 失败实验也必须保留

把 knowledge 配额从 12 提到 22 看似合理，却让 hybrid Knowledge Hit 降到 0%，并让 rerank Semantic Recall 降到 65.57%。这证明问题不是候选数量，而是来源覆盖和类型竞争。

### 19.5 质量、安全、成本必须一起看

最终没有只展示 Recall：还同时报告 Negative Empty、scope、route、content hash、p50/p95 和外部调用复用。Agent 操作真实后台时，一条跨账号或过期证据可能比少召回一条更危险。

---

## 二十、面试讲述模板

### 20.1 两分钟版本

> Sellgent 的记忆达到 3,000 条、知识文档达到 300 份后，原来的最近 8 条召回失效。我搭建了 BM25、qwen3.7 dense、RRF 和 qwen3-rerank 的完整链路，并用 64 个查询变体做 ablation。第一次 hybrid + rerank 的 memory recall 只有 11.48%，knowledge hit 只有 3.23%。我没有直接调权重，而是按阶段排查：先发现 RRF union 后没有截断，配置 32 实际发送 63 条；然后发现 exact-ID 指标把 30～38 条等价 memory 算成错误；接着改用 DashScope 原生 query/document embedding 合同，使 dense semantic recall 达到 100%。Knowledge 仍低时，我发现 synthetic 冲突文档用与 query 完全相同的措辞挤掉了真实来源，于是加入 provenance diversity 和确定性 eligibility gate。最后用一次 rerank 请求离线扫描 0.0～0.9 阈值，选择 0.50。最终 semantic memory recall 97.54%、knowledge hit 85.48%、semantic MRR 99.19%、负样本全部返回空，scope 和失效 route 违规都是 0，并通过真实 Shopify 只读回归。

### 20.2 STAR 结构

#### Situation

记忆和文档达到目标规模后，最近 8 条策略失效；初版 dense/hybrid 指标甚至低于 BM25。

#### Task

建立可用于真实浏览器 agent 的 Hybrid RAG，在提高相关性的同时保持 scope、route、知识原文完整性和拒绝机制。

#### Action

1. 固定 R0 corpus 和 64 个 query variant；
2. 建立 current/BM25/dense/hybrid/rerank ablation；
3. 修复 RRF 候选上限；
4. 审计 exact-ID ground truth，引入严格 semantic group；
5. 接入 query/document role-aware embedding 并版本化索引合同；
6. 通过失败实验排除“单纯增加 knowledge top-k”；
7. 用 provenance diversity 解决候选来源挤占；
8. 对明确 synthetic 来源执行最终 eligibility gate；
9. 一次外部调用完成阈值扫描；
10. 统一端到端延迟，并执行真实 Shopify 回归。

#### Result

Knowledge Hit 3.23% → 85.48%，Exact Memory Recall 11.48% → 27.87%，Semantic Memory Recall 达到 97.54%，Semantic MRR 达到 99.19%，负样本拒绝 100%，四项安全检查零违规。

---

## 二十一、常见追问和回答

### Q1：为什么 BM25 一开始比 Dense 强这么多？

有三个原因：

1. R0 query 中包含大量 SKU、字段名和明确操作词，天然适合 BM25；
2. 初始 embedding 接口没有区分 query/document 角色；
3. exact-ID 指标偏爱 BM25 稳定的 ID tie-break，误判了 dense 找到的等价记录。

修复后 Dense Semantic Memory Recall 达到 100%，Knowledge Hit 达到 80.65%，证明不能只看最初的 exact 数字判断模型质量。

### Q2：为什么 Hybrid 一开始反而比 BM25 差？

Dense 分支当时包含大量噪声，RRF union 后又没有截断，导致融合结果被噪声稀释。Hybrid 只有在两个分支的候选质量和最终边界都正确时才会互补。

### Q3：为什么不用向量分数和 BM25 分数直接加权？

BM25 score 和 cosine similarity 不在同一尺度，而且不同 query 的分布也不同。RRF 只使用各自排名，不要求把两种分数校准到同一数值空间，初期更稳定、更容易解释。

### Q4：为什么不用 LLM 判断 semantic equivalent？

评估标签必须尽量确定、便宜、可重复。R0 memory 有结构化 kind、scope、trigger 和 canonical claim，可以用确定性规则构造等价组，不需要再引入一个概率模型污染 ground truth。

### Q5：为什么 synthetic 来源不直接从索引删除？

它们是专门设计的冲突样本。保留在候选和诊断中，可以验证排序器和 selection 是否会被误导；只是在最终 evidence assembly 阶段，根据明确 provenance 合同拒绝注入。

### Q6：这是不是为了评估集硬编码？

没有按 query、expected ID 或 Shopify 文档名写规则。`synthetic://` 是 corpus 明确声明的测试/非实时来源协议。当前规则只表达“明确标记的测试证据不能成为生产 evidence”。更一般的来源权威度仍应在未来通过 metadata 建模，而不是硬编码某个网站域名。

### Q7：为什么阈值选择 0.50？

0.50 是第一个 Negative Empty 达到 100% 的点，同时 Knowledge Hit 仍为最高的 85.48%。提高到 0.60 只增加少量 Precision，却让 Knowledge Hit 降到 74.19%。

### Q8：99.19% 的 MRR 是否说明系统已经完美？

不是。它说明在这份固定 R0 正样本中，第一条语义相关证据几乎总排在首位。但评估集规模仍有限，knowledge 来源权威模型仍很简单，端到端 p50 约 3.9 秒，真实任务集还需要持续扩展。

### Q9：为什么最终 Precision 没有超过 BM25？

Hybrid + rerank 的 Semantic Precision 为 66.33%，BM25 为 70.11%，低 3.78 个百分点。但它换来了更高的 knowledge hit、MRR 和负样本拒绝。对于 agent，上下文中多一点受控噪声通常比漏掉关键文档或在无证据时误召回更可接受。

### Q10：下一步最值得优化什么？

优先级是：

1. 缓存 knowledge source 完整性检查，降低约 2.4 秒 evidence materialization 成本；
2. 为知识来源增加正式的 authority、status、validity metadata；
3. 对重复 memory 做 canonical 去重和 freshness/version 选择；
4. 扩大真实任务集，不只看 synthetic R0；
5. 在 R4 引入有界 query rewrite/retry，验证困难 query 是否真正受益。

---

## 二十二、局限和后续工作

这次调优完成了 R3，但不代表整个 Agentic RAG 已经结束。

### 22.1 仍然存在的局限

- R0 query 只有 64 个 variant，不能代表所有真实电商后台任务；
- Semantic group 依赖 R0 的结构化重复模式，不能直接泛化为线上自动聚类；
- `synthetic://` eligibility 是明确测试来源合同，不是通用来源可信度系统；
- Dense exact-ID recall 仍低，说明重复记录和版本选择需要治理；
- p50 约 3.9 秒，知识完整性扫描仍有优化空间；
- 当前 R3 是单轮检索，尚未加入 query rewrite、query decomposition 和二次检索。

### 22.2 已冻结的 R3 验收门槛

- Semantic Memory Recall 不低于 97%；
- Knowledge Hit 不低于 80%；
- Semantic MRR 不低于 90%；
- Negative Empty 为 100%；
- Scope violation、invalid route、invalid knowledge evidence 为 0；
- Rerank candidate 不超过配置上限；
- Shopify Products 真实浏览器只读任务通过。

这些门槛会作为后续 R4/R5 改动的防回归基线。

---

## 二十三、完整调优时间线

| 阶段 | 发现或改动 | 最关键观测 | 决策 |
|---|---|---|---|
| B0 | 第一次五模式真实评估 | BM25 97.54%，dense 3.28%，rerank 实际 63 候选 | 不能验收，先查链路 |
| O1 | RRF union 后截断 | 候选稳定 ≤32 | 保留 |
| O2 | Exact/Semantic 双指标 | 最大等价组 38，39 组有等价 ID | 保留，不再误判 dense |
| O3 | Query/document role-aware embedding | Dense Semantic Recall 100% | 保留 |
| 失败实验 | 增加 knowledge 权重并全局 top-4 | Hybrid Knowledge Hit 0%，rerank recall 65.57% | 回滚 |
| O4 | 单次 rerank 扫描十个阈值 | 无额外模型调用 | 保留 |
| O5 | 统一端到端延迟和向量缓存 | 评估可比较、重复运行不重建 4,195 个向量 | 保留 |
| O6-a | Knowledge provenance diversity | Dense Knowledge Hit 3.23% → 80.65% | 保留 |
| O6-b | synthetic 最终资格检查 | Rerank Knowledge Hit →85.48%，forbidden=0 | 保留 |
| B1 | 阈值冻结为 0.50 | Semantic Recall 97.54%，MRR 99.19%，Negative Empty 100% | R3 通过 |
| Browser | Shopify Products 只读回归 | 19 products，17/1/1，无写操作 | R3 关闭 |

---

## 二十四、最终经验总结

这次调优真正提升检索效果的，不是某一个“神奇参数”，而是六个层次逐步变得正确：

1. 候选池边界正确：RRF 后重新截断；
2. 评估口径正确：Exact 和 Semantic 分开；
3. 向量合同正确：Query 和 Document 使用不同输入角色；
4. 候选覆盖正确：真实来源不会被同类 synthetic 文档全部挤出；
5. 最终资格正确：明确非实时测试来源不进入 evidence；
6. 阈值选择正确：用同一批真实分数找到 Recall、Precision 和拒绝率的平衡点。

最终系统的价值不是“使用了 BM25、embedding、RRF、rerank 这些名词”，而是能够用一套可复现的实验解释：每一层复杂度解决了什么问题、改善了哪个指标、带来了什么成本，以及失败时应该回到检索链路的哪一个阶段继续排查。
