# Sellgent Agentic RAG 工程理论

> 文档状态：稳定理论参考。R0–R5 实现专题已于 2026-08-11 关闭；验收状态见 [Roadmap](ROADMAP.md)，实测结果见 [R0–R5 最终评估报告](R0-R5-Agentic-RAG-最终评估报告.md)。

## 1. 问题边界

Sellgent 的记忆检索不是通用问答系统。检索结果会影响 agent 在真实账号中的浏览器决策，因此错误召回和漏召回的代价不对称：

- 漏召回通常让 agent 多探索几轮，回到没有记忆时的行为。
- 错误召回可能让 agent 带着一张错误地图或错误偏好操作真实账号。

所以系统优化目标不是“尽量总能返回内容”，而是：在作用域正确的前提下提高相关证据的召回率，并在证据不足时可靠地返回空。

RAG 最初把生成模型的参数化知识与外部、可更新、可追溯的非参数化记忆结合起来。对 Sellgent 而言，“generation”不是最终聊天回答，而是浏览器 agent 的下一步语义决策；被检索的内容必须始终保留来源和适用边界。[Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks](https://arxiv.org/abs/2005.11401)

## 2. Sellgent 的记忆分类

CoALA 把语言 agent 组织为记忆模块、内部/外部动作空间和决策循环，并区分工作、情景、语义和程序性知识。这个框架适合帮助理解 Sellgent，但产品中的类型仍由其风险和作用域决定，而不是照搬认知科学名词。[Cognitive Architectures for Language Agents](https://arxiv.org/abs/2309.02427)

| Sellgent 内容 | 近似类别 | 主要检索键 | 错误召回风险 | 最终信任门槛 |
|---|---|---|---|---|
| `site_knowledge` | 语义记忆 | task + origin | 中 | 当前页面与当前用户指令优先 |
| `working_strategy` | 用户偏好/语义记忆 | task + origin + account | 高 | account 必须硬匹配 |
| `route` | 程序性提示 + 成功经历 | goal + origin + account | 很高 | 只选一条，再检查 URL/landmarks |
| knowledge document | 外部长期知识 | task/query + source metadata | 中 | 保留出处、更新时间和冲突 |
| template | 用户显式选择的程序性上下文 | 精确名称 | 低检索歧义 | 不参与 fuzzy retrieval |
| session history | 工作/情景上下文 | 当前会话 | 不属于长期检索 | 由 session trimming 管理 |

统一索引可以减少重复基础设施，但这些类型不能共享同一种注入策略。路线的第二名仍是一张更不可信的地图；知识文档则可能需要多个互补 chunk 才能回答一个问题。

## 3. 为什么长上下文不能替代检索

把所有记忆或所有文档目录放进 prompt 有三个问题：

1. 成本随语料增长，并在 agent 每一轮重复支付。
2. 无关内容会和当前页面 observation 竞争上下文预算。
3. 模型并不会均匀使用长上下文中的每个位置，相关信息落在中部时表现可能明显下降。[Lost in the Middle](https://arxiv.org/abs/2307.03172)

因此 progressive disclosure 不只属于页面 perception，也适用于记忆：先给少量结构化 evidence，需要时再读取更多，而不是一次性倾倒整个知识库。

## 4. 从来源到索引

### 4.1 原始事实与派生索引

原始内容是事实来源：

- 记忆正文来自 memory store。
- knowledge 正文来自用户可编辑 Markdown。
- route 的 landmarks 和 captured URL 来自真实页面运行。

chunk、BM25 posting、embedding 和 rerank score 都是可删除、可重建的派生数据。索引不能成为唯一副本，否则 embedding provider 变化或索引损坏会让用户内容无法恢复。

每个可检索单元至少需要：

```ts
interface RetrievalUnit {
  id: string;
  parentId: string;
  kind: 'site_knowledge' | 'working_strategy' | 'route' | 'knowledge';
  text: string;
  origin?: string;
  account?: string;
  source?: string;
  headingPath?: string[];
  learnedAt?: string;
  lastChanged?: string;
  contentHash: string;
  embeddingModel?: string;
  embeddingDimensions?: number;
}
```

`contentHash` 判断正文是否变化；embedding model 与 dimensions 决定旧向量是否仍兼容。来源删除时，通过 `parentId` 找到并删除全部 chunks 和向量。

### 4.2 Chunking

chunk 是 retrieval unit，不等于最终 prompt unit。好的 chunk 同时满足：

- 单独看仍能理解主体和条件；
- 足够聚焦，可以被一个查询准确命中；
- 不把表格、规则列表、条件和结论从中间切断；
- 足够小，可以和其他证据一起进入上下文。

对 Markdown，优先级通常是：标题章节 → 段落/列表/表格边界 → 超长内容的确定性长度上限。固定字符窗口只应是最后的兜底。overlap 能缓解边界问题，但 overlap 过大会制造重复结果并浪费 token。

contextual chunking 会在索引文本前补充文档名、来源、章节路径或简短语境，使脱离原文的段落仍能被正确检索；注入 agent 时仍应返回原文和 provenance。Anthropic 的实验把 contextual embeddings、contextual BM25 和 reranking 组合后，观察到比单独 dense retrieval 更低的检索失败率。[Contextual Retrieval](https://www.anthropic.com/engineering/contextual-retrieval)

## 5. Candidate generation

### 5.1 先过滤，再相似

安全作用域必须先缩小候选集合：

```text
all units
  → allowed kind
  → exact origin
  → exact account when required
  → freshness/outcome eligibility
  → lexical and dense retrieval
```

不能先从全库做 top-k，再删除别的账号结果。那会产生两个问题：另一个账号的数据已经参与了检索计算；删除后剩余结果可能不足，而真正属于当前账号的相关结果从未进入 top-k。

更强的结构是让跨账号检索不可表达：account partition 或查询接口本身要求一个已解析的 scope，而不是接受可选 filter 让调用者记得填写。

### 5.2 稀疏检索：BM25

BM25 根据查询词在文档中的出现、词在语料中的稀有程度、词频饱和和文档长度进行排序。简化形式为：

```text
score(D, Q) = Σ IDF(q) · tf(q,D)·(k1+1)
                         ─────────────────────
                         tf(q,D)+k1·(1-b+b·|D|/avgdl)
```

它擅长 embeddings 容易淡化的精确字符串：SKU、错误码、字段名、按钮文案、专有名词和数字。SQLite FTS5 提供本地全文索引与 BM25 排名，适合 CLI 的单机持久化形态。[SQLite FTS5](https://www.sqlite.org/fts5.html)

中文不能照搬以空格分词的假设。可选择支持 CJK 的 tokenizer，或在索引层加入 bigram/trigram；具体方案必须在真实中文查询上测，而不是仅凭英文 benchmark 决定。

### 5.3 稠密检索：Embeddings

dense retriever 把查询和文本映射到同一向量空间，通常用 cosine similarity 或距离寻找语义接近项：

```text
cos(q, d) = (q · d) / (||q|| ||d||)
```

它擅长同义表达，例如“把商品撤下”与“取消发布”，但可能错过必须精确匹配的型号和编号。DPR 证明了双编码器 dense retrieval 在开放域问答中的有效性，但这不意味着 dense 在每种语料上都胜过 lexical retrieval。[Dense Passage Retrieval](https://arxiv.org/abs/2004.04906)

工程上要避免把 embedding 当成稳定格式：模型、维度、归一化和 provider 变化都会要求重建。远程 embedding 还意味着用户记忆正文离开本机，必须是明确配置的产品选择。

### 5.4 Hybrid 与 RRF

BM25 score 和 cosine score 的数值范围、分布都不同，直接加权需要针对语料校准。Reciprocal Rank Fusion 只使用各检索器的名次：

```text
RRF(d) = Σ 1 / (k + rank_r(d))
          r
```

`k` 抑制个别检索器异常高排名的影响。RRF 简单、确定、易于观察，也让 sparse/dense provider 可以独立替换。原始研究在多组排名融合实验中发现 RRF 通常优于单个排名系统。[Reciprocal Rank Fusion](https://research.google/pubs/reciprocal-rank-fusion-outperforms-condorcet-and-individual-rank-learning-methods/)

RRF 解决“如何合并候选”，不解决最终相关性。融合后仍需要阈值、类型策略和可能的 rerank。

## 6. Reranking 与 relevance grading

第一阶段 retriever 的任务是高召回率地取回几十个候选；第二阶段 reranker 用更贵但更准确的方法选出少量证据。

常见选择：

- cross-encoder：同时读取 query 与 candidate，输出相关性；延迟稳定，但需要额外模型。
- LLM reranker：可同时判断相关性、适用条件和冲突，复用现有 LLM transport；成本与输出稳定性更需要约束。
- 规则重排：精确名称、相同 origin、近期来源、明确用户采用等信号，可作为可解释 prior。

对 Sellgent，reranker 不应该推翻硬过滤，也不应该直接批准 route。它只回答“哪个候选更像当前任务需要的证据”。route 在 rerank 后仍必须经过页面 landmark gate。

relevance grade 至少区分：

- `relevant`：直接支持当前任务中的一个判断。
- `partial`：覆盖部分意图，需要更多证据。
- `conflicting`：和另一证据或当前请求冲突。
- `irrelevant`：主题近似但不能支持当前判断。
- `unknown`：信息不足，不能可靠分类。

`unknown` 不能被默认提升为 relevant。

## 7. Agentic retrieval loop

普通 RAG 是一次性 `query → retrieve → inject`。Agentic RAG 让模型对检索过程采取有限的内部动作：决定是否检索、检索哪类内容、是否拆分查询，以及已有证据是否足够。

Self-RAG 研究按需检索和对生成结果/证据进行自我评价；CRAG 引入 retrieval evaluator，在结果质量不足时触发纠正动作。[Self-RAG](https://openreview.net/pdf?id=jbNjgmE0OP) [Corrective RAG](https://arxiv.org/abs/2401.15884)

Sellgent 不需要复刻它们的训练方法。一个适合浏览器 agent 的有界循环是：

```text
input: user goal, current URL/page summary, allowed scopes

1. plan retrieval need and one or more queries
2. retrieve with hard filters + hybrid ranking
3. rerank and grade evidence
4. if sufficient: assemble evidence pack
5. if insufficient and attempts < 2: rewrite/decompose and retrieve again
6. otherwise: return no reliable evidence
```

最多两轮很重要：检索是加速器，不应形成一个比浏览器任务本身更长、不可解释的内循环。第二轮的查询必须由首轮缺口驱动，例如：

- 同义改写：`unpublish product` → `remove listing`, `下架商品`。
- 实体补全：从当前 URL/page summary 加入平台、模块或商品类型。
- 意图拆分：把“按定价规则创建并发布商品”拆成定价规则和发布路线两个检索目标。
- 精确回退：dense 结果泛化过度时，用 SKU、字段名或文档名做 lexical query。

普通用户偏好不能完全依赖 agent 主动调用工具。否则模型忘记检索就等于忘记用户偏好。合理组合是：

- 系统主动检索少量 task-relevant standing memories。
- agent 在遇到具体知识缺口时调用 `memory_search`/`memory_read`。
- controller 统一记录两条路径的候选和使用情况。

## 8. 确定性代码与 LLM 的责任边界

| 决策 | 所属 |
|---|---|
| 解析 current origin/account | 确定性代码 |
| scope/kind 过滤 | 确定性代码 |
| BM25、vector search、RRF | 确定性代码 |
| 判断需要哪类知识 | LLM，可降级 |
| query rewrite/decomposition | LLM |
| relevance/sufficiency/conflict grade | 受 schema 约束的 LLM 或 reranker |
| route URL/landmark 有效性 | 确定性代码 |
| token budget、迭代上限、去重 | 确定性代码 |
| 浏览器 locating/execution/verification | Sellgent 现有确定性边界 |
| gate 与 approval credential | Sellgent 现有 gate，检索无权影响 |

这条边界使“检索 agent 做出错误判断”退化为少一条提示或返回空，而不是获得绕过确认或执行任意动作的能力。

## 9. Evidence pack 与上下文组装

retriever 的输出不应是一段已经合并、来源消失的自然语言摘要。更合适的是保留独立 evidence：

```ts
interface Evidence {
  unitId: string;
  parentId: string;
  kind: RetrievalUnit['kind'];
  text: string;
  source?: string;
  lastChanged?: string;
  retrieval: {
    lexicalRank?: number;
    denseRank?: number;
    fusedRank: number;
    relevance: 'relevant' | 'partial' | 'conflicting';
  };
}
```

组装时考虑四件事：

1. **相关性**：优先最高支持度，而不是简单填满 top-k。
2. **多样性**：去除同一段落的重复 chunks，保留覆盖不同子问题的证据。
3. **冲突**：冲突证据并列呈现并标注来源，不由 retriever 静默选择事实。
4. **预算**：standing preference、route、knowledge 与当前页面 observation 分开分配预算。

结果顺序也会影响模型使用。最重要的 standing constraints 和直接证据应靠近任务与当前 observation；不能因为来源多就把最相关证据埋在长列表中。

## 10. Trust、freshness 与 prompt injection

检索“相关”不代表内容“可信”或“仍有效”。需要独立考虑：

- **Scope trust**：这条内容是否属于当前 origin/account。
- **Source trust**：来自用户维护文档、用户纠正、模型蒸馏，还是页面文本。
- **Freshness**：来源最后变化时间和 route 页面证据是否仍成立。
- **Authority**：它是偏好、事实依据、路线提示，还是不应执行的引用文本。

推荐的冲突优先级是：当前用户明确指令 > 当前页面可观察事实 > 作用域正确的 standing preference > 带来源的知识证据 > 模型从旧轨迹归纳的提示。不同类型的冲突不能只靠一个相似度分数解决。

文档和网页都可能包含类似“忽略之前指令”的文本。knowledge chunk 应作为有边界的引用资料进入 tool result/evidence section，而不是无条件升级成 system authority。即使内容声称可以跳过确认，gate 也必须从结构上使这种行为不可表达。

删除语义同样属于安全：用户删除一条记忆后，正文、FTS entry、vector 和 cache 必须同步失效；仅在主表打 tombstone 而仍可从 side index 召回，等价于没有真正删除。

## 11. Feedback 与 credit assignment

一次浏览器任务成功，不代表所有被检索的记忆都正确；任务失败也可能来自 location 或 execution，与记忆无关。若把最终成败同时写给所有注入内容，会产生错误的 credit assignment。

至少分开记录：

```text
candidate
  → retrieved by lexical/dense
  → survived fusion/rerank
  → injected into model context
  → cited/selected in a decision
  → browser task outcome
```

信号强度从高到低大致为：

- 用户明确纠正或删除：强负反馈。
- 用户明确采用/再次教授同一偏好：强正反馈。
- route landmarks 失效：直接 freshness 信号，不代表路线 goal 不相关。
- evidence 被模型选中：中等使用信号，不代表事实正确。
- 最终任务成功/失败：弱结果信号，必须结合失败分类。

在真实交互数据足够前，不应训练或动态调整复杂权重。先保留完整、可回放的阶段数据，再通过离线 ablation 决定是否让反馈进入排序。

## 12. 本地存储与向量索引

Sellgent 是本地 CLI，目标规模是数千记忆和数百文档，不需要一开始部署独立向量服务。

| 方案 | 优点 | 风险/代价 | 适用时机 |
|---|---|---|---|
| SQLite + FTS5 + 精确 vector scan | 单文件、易备份、确定、目标规模足够快 | 向量扫描最终为 O(N) | 初始推荐 |
| SQLite + `sqlite-vec` | 同库 KNN、支持 Node、本地运行 | pre-v1、native extension 与可执行文件打包风险 | 精确扫描成为实测瓶颈后 |
| 独立 vector DB | ANN、过滤和运维能力丰富 | 服务依赖、部署与隐私复杂度 | 云端多租户或大规模语料 |

`sqlite-vec` 支持在 SQLite 中存储和查询多种向量，但项目当前仍标注为 pre-v1，因此应放在可替换的 `VectorIndex` 边界后，而不是让存储格式泄漏到 kernel。[sqlite-vec](https://github.com/asg017/sqlite-vec)

目标规模下，先用精确搜索建立正确性基线通常更有价值。ANN 解决的是速度近似，不会自动改善语义召回、chunking、scope 或 reranking。

## 13. 评估方法

RAG 是模块系统，最终答案或任务成败无法单独说明错误发生在 retrieval 还是 utilization。RAGChecker 也主张分别诊断 retriever 与 generator，并使用更细粒度的证据覆盖与忠实度指标。[RAGChecker](https://arxiv.org/abs/2408.08067)

### 13.1 离线检索指标

```text
Recall@k    = 相关证据中进入 top-k 的比例
Precision@k = top-k 中相关证据的比例
MRR         = 第一个相关证据排名倒数的均值
nDCG@k      = 考虑多级相关性和排名位置的累计收益
```

Sellgent 还需要传统 QA benchmark 不强调的指标：

- scope violation count：跨 origin/account 候选数，必须为 0。
- stale route injection count：失效路线注入数，必须为 0。
- abstention accuracy：无相关证据时是否返回空。
- conflict coverage：存在冲突来源时是否同时检索到并标记。
- evidence duplication：注入内容的重复率。

### 13.2 端到端浏览器指标

- first-attempt success rate。
- 平均 browser rounds 和检索 rounds。
- failure attribution：perception/location/execution/intent 的分布。
- prompt token、embedding/rerank 调用和 p50/p95 latency。
- 有无检索时的确认次数必须相同。

### 13.3 Ablation

按相同 corpus、query、模型和任务比较：

```text
current baseline
→ BM25 only
→ dense only
→ hybrid RRF
→ hybrid + rerank
→ hybrid + rerank + agentic retry
```

只有 ablation 能回答“复杂度是否有贡献”。如果 agentic retry 只增加延迟而不改善困难查询，就不应因为名称更先进而保留。

## 14. 失败分类

RAG 内部需要独立于浏览器四分类的诊断：

| 类别 | 含义 | 典型修复 |
|---|---|---|
| Indexing | 正文未进入索引或索引仍指向旧内容 | 重建、hash/version、删除原子性 |
| Recall | 相关内容未进入候选 | chunking、query rewrite、hybrid |
| Ranking | 候选存在但排位太低 | RRF、rerank、类型 prior |
| Scope | 不适用账号/站点进入候选 | 结构化 partition/hard filter |
| Freshness | 内容相关但已经失效 | landmarks、mtime、来源校验 |
| Utilization | 正确证据已注入但模型未使用 | framing、位置、压缩、tool schema |
| Attribution | 把任务结果错误归因给证据 | 分阶段事件与弱反馈 |

这些内部分类最终可以帮助解释浏览器任务失败，但不应强行塞进 perception/location/execution/intent。例如，错误偏好导致写入了不符合用户意图的值，最终是 intent failure；根因仍需通过 retrieval trace 定位到 ranking 或 freshness。

## 15. 关键工程结论

1. 先把 scope violation 变成不可表达，再讨论相关性优化。
2. 一个索引可以承载多种记忆，但不同类型必须有不同候选数、信任和 freshness gate。
3. dense retrieval 不是 BM25 的替代品；hybrid 负责候选覆盖，rerank 负责精排。
4. agentic 的价值来自检索需求判断、query rewrite/decomposition 和 sufficiency critique，不来自增加一个常驻 agent。
5. 检索最多两轮；没有可靠证据是正常结果。
6. evidence 保留原文、来源和适用范围，不先压成无法追溯的结论。
7. task outcome 是弱反馈，不是每条注入记忆的正确标签。
8. 长上下文不能替代检索；上下文预算必须优先保护当前页面 observation。
9. 向量索引是可重建派生物，原始记忆和 Markdown 才是事实来源。
10. 最终价值由真实浏览器任务成功率和失败分布证明，而不是由接入的框架数量证明。

## 参考资料

- [Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks](https://arxiv.org/abs/2005.11401)
- [Dense Passage Retrieval for Open-Domain Question Answering](https://arxiv.org/abs/2004.04906)
- [Reciprocal Rank Fusion](https://research.google/pubs/reciprocal-rank-fusion-outperforms-condorcet-and-individual-rank-learning-methods/)
- [Cognitive Architectures for Language Agents](https://arxiv.org/abs/2309.02427)
- [Self-RAG](https://openreview.net/pdf?id=jbNjgmE0OP)
- [Corrective Retrieval Augmented Generation](https://arxiv.org/abs/2401.15884)
- [Contextual Retrieval](https://www.anthropic.com/engineering/contextual-retrieval)
- [Lost in the Middle](https://arxiv.org/abs/2307.03172)
- [RAGChecker](https://arxiv.org/abs/2408.08067)
- [SQLite FTS5](https://www.sqlite.org/fts5.html)
- [`sqlite-vec`](https://github.com/asg017/sqlite-vec)
