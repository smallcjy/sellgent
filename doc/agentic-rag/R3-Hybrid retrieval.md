# R3-1

R3-1 的核心不是“加一张 FTS 表”，而是建立一个安全、可重建、真正被运行路径
  使用的稀疏检索纵向切片：

  用户任务 + 当前 origin/account
          ↓
  构造明确 RetrievalScope
          ↓
  检索前过滤 kind/origin/account/status
          ↓
  BM25 候选生成
          ↓
  返回带 rank 和 provenance 的候选
          ↓
  当前阶段只让 site_knowledge / working_strategy 进入 MemoryPort

  ## 一、当前实现的问题

  现有行为很明确：

  - MemoryStore.recall() 不接收任务 query。
  - 只按 origin/account 过滤，然后取最新 8 条。
  - 一个一年前但高度相关的记忆，会被 8 条新但无关的记忆挤掉。
  - knowledge 每轮注入完整文档目录，再由模型猜应该读取哪篇。
  - route 单独做词面匹配和 landmark 校验。

  也就是说，当前作用域隔离已经存在，但没有“任务相关性排序”。

  相关边界位于：

  - src/memory/memoryStore.ts:121
  - src/memory/memoryService.ts:89
  - src/memory/templateStore.ts:454

  ## 二、统一检索单元怎么设计

  不建议把 search(query) 直接塞进 MemoryStore。MemoryStore 负责事实记录的读
  写、删除和迁移；检索索引是可重建派生物，两者生命周期不同。

  建议建立独立的窄接口：

  interface SparseRetrievalRequest {
    query: string;
    scope: ResolvedRetrievalScope;
    kinds: readonly RetrievalKind[];
    limit: number;
  }

  interface SparseCandidate {
    unitId: string;
    parentId: string;
    kind: 'site_knowledge' | 'working_strategy' | 'route' | 'knowledge';
    lexicalRank: number;
    lexicalScore: number; // 仅诊断，不作为置信度
    contentHash: string;
    source?: string;
    lastChanged?: string;
  }

  不同来源映射如下：

   类型                检索标题/上下文     检索正文      作用域
  ━━━━━━━━━━━━━━━━━━  ━━━━━━━━━━━━━━━━━━  ━━━━━━━━━━━━  ━━━━━━━━━━━━━━━━━━━
   site_knowledge      trigger、kind       memory        exact origin
                                           text
  ──────────────────  ──────────────────  ────────────  ───────────────────
   working_strategy    trigger、kind       memory        exact origin +
                                           text          account
  ──────────────────  ──────────────────  ────────────  ───────────────────
   route               route goal          route path    exact origin +
                                                         account
  ──────────────────  ──────────────────  ────────────  ───────────────────
   knowledge           文档名、source、    R2 的         当前为用户全局知
                       heading path        indexText     识

  unitId 应包含类型前缀，例如 memory:<id>、knowledge:<chunkId>，避免不同表
  的原始 ID 碰撞。

  ## 三、作用域如何做到检索前过滤

  不能采用：

  全库 BM25 top-30 → 删除其他账号结果

  因为正确账号的相关结果可能已经被挤出 top-30。

  查询必须在 ORDER BY bm25(...) LIMIT ? 之前限定候选：

  WHERE sparse_fts MATCH ?
    AND (
      scope_kind = 'global'
      OR (scope_kind = 'origin' AND origin = ?)
      OR (
        scope_kind = 'account'
        AND origin = ?
        AND account = ?
      )
    )
  ORDER BY bm25(...)
  LIMIT ?

  接口也不应使用一个容易漏填的 account?: string。推荐显式表达账号是否解析成
  功：

  type ResolvedRetrievalScope =
    | { origin: string; account: { status: 'identified'; id: string } }
    | { origin: string; account: { status: 'unavailable' } };

  账号无法识别时，查询构造器根本不生成 account 分支，因此 working_strategy
  和 route 不可能进入候选。

  ### Knowledge 的作用域问题

  当前 knowledge schema 没有 origin/account，工程上应把它解释为“用户全局知
  识库”，不能从正文里的“这个规则属于某账号”推断作用域。

  后续如果需要账号级知识文档，必须增加结构化 frontmatter 和数据库列；不能依
  靠 embedding 或 BM25理解正文后自行隔离。R3-1 不建议暗中引入这种推断。

  ## 四、FTS5 数据模型

  memory 与 knowledge 已经存放在同一个 memory.sqlite，适合建立统一派生索
  引：

  memory_entries ──────┐
                       ├─→ sparse_units ─→ sparse_units_fts
  knowledge_chunks ────┘

  sparse_units 保存：

  - canonical unit ID 和 parent ID
  - kind
  - scope kind、origin、account
  - title/context/body 的规范化索引文本
  - content/index hash
  - source、lastChanged
  - canonical 状态

  FTS5 使用 external-content 方式指向 sparse_units。这样文本只在派生表保存
  一份，FTS posting 损坏后可以完整重建。

  索引状态继续复用 R1 的 retrieval_index_state：

  - format_version：表结构和序列化版本。
  - config_hash：tokenizer、字段权重、query analyzer 配置。
  - source_digest：所有参与检索的 memory content hash 和 knowledge index
    hash。

  - generation：重建代数。
  - status/index_error：损坏诊断。

  检索前发现版本、digest、行数或 FTS integrity 不一致时，事务内幂等重建；重
  建失败则返回无记忆，不能继续使用已知陈旧索引。

  ## 五、中文分词方案

  我刚才在 Sellgent 当前 Node/SQLite 运行时做了内存实验：

   查询                  unicode61    trigram
  ━━━━━━━━━━━━━━━━━━━━  ━━━━━━━━━━━  ━━━━━━━━━
   产品状态                      0          1
  ────────────────────  ───────────  ─────────
   发布前                        0          1
  ────────────────────  ───────────  ─────────
   SKU                           1          1
  ────────────────────  ───────────  ─────────
   产品（两字）                  0          0
  ────────────────────  ───────────  ─────────
   AB-1234 原始 MATCH            0          0

  结论：

  - 原始 unicode61 不适合连续中文。
  - trigram 能处理三个字以上的中文子串。
  - trigram 无法处理两字符查询。
  - SKU、错误码里的连字符会被 FTS 查询语法解释，不能直接把用户输入传给
    MATCH。

  推荐使用：

  unicode61 + Sellgent 自己的确定性 lexical analyzer。

  索引和查询两边执行相同规范化：

  1. Unicode NFKC。
  2. 英文转小写。
  3. 中文连续文本生成 unigram/bigram 检索 token。
  4. INV-404 同时生成 inv404、inv、404。
  5. 所有 MATCH token 由代码安全引用，不把用户原文当作 FTS 表达式。
  6. 文档名、heading/trigger、正文分列，并给名称和 heading 更高 BM25 column
     weight。

  这样同时覆盖：

  - 两字中文字段名，如“产品”“库存”。
  - 较长中文词，如“无忧标准渠道”。
  - SKU、错误码、型号。
  - 英文自然词。
  - 文档名和 heading path。

  这里不需要安装原生中文 tokenizer，也避免引入新的部署依赖。

  ## 六、BM25 分数怎么使用

  BM25 分数只能用于同一次 lexical 查询内部排序，不能把它理解成“相关概率”。

  R3-1 输出：

  - lexicalScore：诊断使用。
  - lexicalRank：未来交给 RRF。
  - matchedTerms：解释为何进入候选。
  - 稳定 tie-break：同分按 unitId。

  候选上限暂时不直接规定 20、30 或 50。根据路线图“指标未测量前不设阈值”，先
  在 R0 查询集画 Recall@k 曲线，再选择能覆盖预期证据的最小 k。

  ## 七、关于负样本需要修正一个表述

  我之前说“R3-1 的 PTO 负样本必须返回空”，这个验收点过早了。

  BM25 candidate generation 的职责是高召回。例如查询：

  > find the employee PTO policy

  语料里有很多 policy，所以 BM25 可能合理地产生一些弱候选。最终判断它们不相
  关并返回空，是 R3-3 rerank/abstention 的职责。

  因此 R3-1 对负样本应该验证：

  - 不能出现其他账号或 origin 的候选。
  - 记录候选噪声和排名。
  - 不把候选直接视为可信 evidence。
  - 最终不得因为 top-k 未填满而注入，留到 R3-3完成。

  ## 八、R3-1 的实际接入范围

  为了满足真实浏览器成功检查，R3-1 不能只留下一个无人调用的 retriever。

  需要把：

  recallForCurrentPage(signal)

  收窄地调整为：

  recallForCurrentPage(request, signal)

  kernel 只多传当前用户指令，仍然不知道 SQLite、BM25 或 candidate。

  R3-1 中：

  - site_knowledge/working_strategy 开始使用 BM25 结果。
  - route 进入统一索引但继续走原有 bestRoute + URL + landmarks 路径。
  - knowledge chunks 在 trace 中证明可以检索，但暂不自动注入；类型策略接入
    留给 R3-4。

  - 没有 sparse 结果或索引故障时返回空记忆，浏览器任务继续运行。

  ## R3-1 最终成功标准

  实现前会将它收敛为一句可执行检查：

  > 在隔离的 R0 3,000 条 memory 和 300 份 knowledge 上运行同一组 lexical
  > queries，预期精确证据进入候选 top-k、所有 forbidden scope 候选为零、索
  > 引重建前后排名一致，并在真实 Shopify Products 只读任务中确认相关旧记忆
  > 能够被召回且页面结果无回归。

  这个设计既完成 BM25，又不会提前混入 dense、rerank 或 R4 的 query
  rewrite。

  # R3-2

  R3-2 的目标是：在 R3-1 的 BM25 旁边增加语义召回，然后用 RRF 合并两种排
  名。它不负责最终相关性判断，rerank 和拒绝机制仍属于 R3-3。

  整体链路是：

  用户任务
    │
    ├─→ BM25 → lexical candidates ─┐
    │                              ├─→ RRF → fused candidates
    └─→ query embedding            │
          ↓                        │
        scoped cosine scan         │
          ↓                        │
        dense candidates ──────────┘

  ## 1. EmbeddingPort 怎么设计

  Embedding 不应塞进现有 LlmClient.chat()，因为两者是不同能力：

  - Chat 接收 messages/tools，生成文字或工具调用。
  - Embedding 接收一批文本，返回固定维度向量。
  - Chat 模型不一定支持 embedding endpoint。
  - embedding provider 故障不能影响正常 LLM/browser 任务。

  建议单独建立：

  interface EmbeddingModelContract {
    provider: string;
    model: string;
    version: string;
    dimensions: number;
    normalization: 'l2';
    encoding: 'float32-le-v1';
  }

  interface EmbeddingPort {
    readonly contract: EmbeddingModelContract;

    embed(
      texts: readonly string[],
      signal?: AbortSignal,
    ): Promise<Float32Array[]>;
  }

  实现上继续复用现有 OpenAI-compatible SDK transport，调用 embedding
  endpoint，不自行写 HTTP client。

  ### 为什么必须独立配置

  不能自动复用：

  LLM_API_KEY
  LLM_BASE_URL
  LLM_MODEL

  否则用户只是配置了聊天模型，Sellgent 就会静默把全部记忆和知识文档发送给新
  增服务，违反路线图的隐私边界。

  推荐明确配置：

  EMBEDDING_ENABLED=true
  EMBEDDING_PROVIDER=openai-compatible
  EMBEDDING_BASE_URL=...
  EMBEDDING_API_KEY=...
  EMBEDDING_MODEL=...
  EMBEDDING_DIMENSIONS=...
  EMBEDDING_VERSION=...

  即使 embedding 与 LLM 使用同一个服务，用户也要显式填写。未配置或
  EMBEDDING_ENABLED 不为 true 时：

  - 不创建远程 client。
  - 不发送任何 memory/knowledge。
  - Hybrid 自动表现为 BM25-only。
  - 浏览器任务照常运行。

  ## 2. 哪些文本进入 embedding

  Embedding 必须使用语义原文，不能使用 R3-1 生成的中文 bigram 和 identifier
  expansion。

  不同类型的 dense text：

   类型                Dense text
  ━━━━━━━━━━━━━━━━━━  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   site_knowledge      trigger + memory text
  ──────────────────  ────────────────────────────────
   working_strategy    trigger + memory text
  ──────────────────  ────────────────────────────────
   route               route goal + route path
  ──────────────────  ────────────────────────────────
   knowledge           R2 生成的 contextual indexText

  例如：

  Memory kind: working strategy
  Trigger: change a product price
  Content: check the minimum margin rule before lowering a product price

  Knowledge 继续使用：

  Document: 定价器知识文档
  Source: ...
  Section: 国家物流资费 > 第一组

  原始 chunk 内容

  但最终给模型的 evidence 仍通过 readKnowledgeEvidence() 读取原文，不会把
  contextual prefix 当成用户资料注入。

  以下内容不会进入 embedding：

  - account profile path。
  - API key 或其他秘密。
  - browser page snapshot。
  - audit log。
  - approval credential。
  - FTS bigram/trigram expansion。
  - memory success/failure 计数。

  origin/account 只参与硬过滤，不参与语义向量。

  ## 3. 向量如何存入 SQLite

  R1 已经有：

  - embedding_models
  - chunk_embeddings

  但 chunk_embeddings 只能表达 knowledge chunk，无法覆盖 memory 和 route。
  R3-2 建议增加统一派生表：

  CREATE TABLE retrieval_embeddings (
    unit_id       TEXT NOT NULL,
    model_id      TEXT NOT NULL,
    index_hash    TEXT NOT NULL,
    vector        BLOB NOT NULL,
    status        TEXT NOT NULL,
    index_error   TEXT,
    embedded_at   TEXT NOT NULL,

    PRIMARY KEY (unit_id, model_id)
  );

  这里不把 unit_id 外键绑定到 FTS 表，因为：

  - FTS 是可整体重建的派生索引。
  - 重建 FTS 不应该导致所有 embedding 被级联删除并重新付费计算。
  - 向量有效性由稳定 unit_id + index_hash + model_id 决定。

  检索时只有同时满足以下条件的向量才可用：

  unit 仍然存在
  AND vector.index_hash = unit.index_hash
  AND model_id 是当前 active model
  AND vector.status = ready
  AND vector 维度正确且所有值有限

  来源修改后 index_hash 会改变，旧向量立即失效，即使后台还没生成新向量，也
  不会错误使用旧内容。

  ### 向量编码

  建议统一：

  - Float32Array
  - little-endian
  - L2 normalization
  - 编码版本 float32-le-v1

  向量写入前检查：

  length === configured dimensions
  所有值为 finite
  norm > 0

  客户端统一进行 L2 normalization。这样 cosine similarity 可以简化成 dot
  product：

  cosine(q, d) = normalized(q) · normalized(d)

  模型、维度、归一化或编码版本变化时，旧向量保留但不再兼容；新索引可以增量
  重建。

  ## 4. Embedding 索引如何建立

  不建议首次启动时阻塞 CLI，把 4,000 多条内容全部 embedding 完才允许用户操
  作。

  推荐非阻塞增量同步：

  应用启动
    ↓
  embedding 未配置
    → 只运行 BM25

  embedding 已配置
    ↓
  比较 model contract + source digest
    ↓
  索引完整
    → dense ready

  索引缺失或内容变化
    → 后台批量生成缺失/过期向量
    → 当前浏览器任务继续使用 BM25
    → 全部完成后 dense state 切换为 ready

  同步过程：

  1. 读取所有 retrieval units。
  2. 删除已经没有来源的 orphan vectors。
  3. 按 unit_id + index_hash + model_id 找出缺失项。
  4. 批量调用 EmbeddingPort.embed()。
  5. 每批事务写入 SQLite。
  6. 所有 unit 完成后，写入 retrieval_index_state：

  component = dense-retrieval
  format_version
  config_hash
  source_digest
  generation
  status = ready

  如果进程中断：

  - 已完成的批次保留。
  - dense state 不会被标记为完整。
  - 下次启动只补缺失部分。
  - 浏览器任务继续 BM25-only。

  如果 provider 报错：

  - 保存脱敏错误原因。
  - 不阻塞当前任务。
  - 不删除已经兼容的旧向量。
  - 在索引完整前不启用不完整 dense 排名。

  ### Token 成本

  Embedding 与让 LLM 生成 3,000 条语料不同：

  - 不生成文本，没有 output token。
  - corpus 只在首次建立或内容改变时计算。
  - 未改变的 4,000 条内容不会重复 embedding。
  - 查询阶段每个用户任务通常只 embedding 一条短 query。
  - 支持批量请求。

  所以成本主要是一次性输入向量化，而不是每轮把全部 corpus 发给生成模型。

  ## 5. Dense retrieval 如何得到候选

  用户输入：

  > 把这个商品撤下

  Dense 可能命中：

  change product status from Active to Draft
  remove product from online sales channel
  unpublish a product
  archive discontinued products

  即使这些文本没有出现“撤下”，embedding 仍可能识别：

  撤下 ≈ 下架 ≈ unpublish ≈ remove from channel

  检索步骤：

  1. 对用户 query 生成一个向量。
  2. 从 SQLite 读取当前 scope 内兼容的向量。
  3. 在 TypeScript 中逐条计算 dot product。
  4. 按 cosine 从高到低排序。
  5. 返回 dense top-k。

  关键 SQL 必须先过滤 scope：

  SELECT ...
  FROM retrieval_embeddings e
  JOIN sparse_retrieval_units u ON u.unit_id = e.unit_id
  WHERE e.model_id = ?
    AND e.index_hash = u.index_hash
    AND u.kind IN (...)
    AND (
      u.scope_kind = 'global'
      OR (u.scope_kind = 'origin' AND u.origin = ?)
      OR (
        u.scope_kind = 'account'
        AND u.origin = ?
        AND u.account = ?
      )
    );

  只有查询结果中的向量才进入 cosine scan。其他账号的向量不会被加载，也不会
  参与相似度或 top-k 计算。

  ## 6. 为什么先做精确扫描

  目标规模大约是：

  3,000 memory
  + 约 1,200 knowledge chunks
  ≈ 4,200 vectors

  假设每个向量 1,536 维：

  4,200 × 1,536 ≈ 645 万次乘加
  向量原始大小约 25 MB

  对本地 CLI 来说，这个规模适合精确扫描：

  - 实现简单。
  - 没有 ANN 召回损失。
  - scope 过滤清晰。
  - 结果确定，方便评估。
  - 不需要 sqlite-vec native extension 或独立 vector DB。

  只有真实 p95 latency 证明精确扫描是瓶颈后，才考虑 sqlite-vec 或 ANN。ANN
  解决速度，不会改善 embedding 质量、scope、chunking 或 rerank。

  ## 7. RRF 如何融合 BM25 和 Dense

  BM25 和 cosine 分数不能直接相加：

  BM25:  -18.7、-12.3、-4.1
  cosine: 0.83、0.79、0.61

  它们的范围和分布完全不同。RRF 只使用名次：

  RRF(candidate) =
      lexical 存在时 1 / (k + lexicalRank)
    + dense 存在时   1 / (k + denseRank)

  初始使用论文和工程实践中常见的：

  k = 60

  这里的 k 是排名阻尼常量，不是 top-k 数量。它会进入 config hash，之后可以
  通过同一评估集调整。

  例如：

   Candidate    BM25 rank    Dense rank            RRF
  ━━━━━━━━━━━  ━━━━━━━━━━━  ━━━━━━━━━━━━  ━━━━━━━━━━━━━
   A                    1            10    1/61 + 1/70
  ───────────  ───────────  ────────────  ─────────────
   B                    —             1           1/61
  ───────────  ───────────  ────────────  ─────────────
   C                    5             4    1/65 + 1/64

  A 和 C 同时得到两路检索支持，通常会排在仅由一路召回的 B 前面。

  融合结果保存：

  interface HybridCandidate {
    unitId: string;
    kind: RetrievalKind;

    lexicalRank?: number;
    lexicalScore?: number;

    denseRank?: number;
    cosineScore?: number;

    fusedRank: number;
    rrfScore: number;
  }

  其中：

  - lexicalScore 和 cosineScore 只用于诊断。
  - 排名融合只看 rank。
  - 相同候选用 unitId 去重。
  - 同分时依次比较最佳单路 rank、unitId，保证重启后稳定。

  ## 8. 降级行为

  R3-2 必须形成这条明确链路：

  Hybrid ready
    → BM25 + Dense + RRF

  Embedding 未配置
    → BM25 only

  Dense index 正在建立
    → BM25 only

  Query embedding 请求失败
    → BM25 only

  Dense vector 损坏或维度不兼容
    → 排除该 vector，其余兼容 vector 可用
    → dense 完整性不足时整体退回 BM25

  BM25 无结果但 Dense 正常
    → Dense candidates

  BM25 与 Dense 都无结果
    → []

  不能因为 embedding 服务不可用而：

  - 阻塞浏览器任务。
  - 让整个 turn 失败。
  - 使用旧模型向量。
  - 自动切换到另一个未配置的 provider。
  - 回退到“最近 8 条”无 query 召回。

  ## 9. R3-2 与 R3-3 的边界

  R3-2 只负责 candidate generation 和 fusion。

  它不判断：

  - 候选是否真正支持当前任务。
  - 候选是否只是主题相似。
  - 多条候选是否冲突。
  - 最终应该注入几条。
  - 是否应该明确返回无可靠证据。

  例如 dense 为“撤下商品”召回：

  - Draft
  - Archive
  - Unpublish
  - Remove sales channel

  这些在语义上都接近，但业务含义不同。R3-2 应保证它们进入有限候选；R3-3
  reranker 再根据任务和适用条件排序或拒绝。

  ## 10. 如何验证

  R3-2 会有三层验证。

  确定性 trace 使用一个假的 EmbeddingPort，不给外部服务发送内容，用固定向量
  证明：

  - 同义查询能够进入 dense candidates。
  - BM25-only、dense-only、hybrid 三份排名都可观测。
  - RRF 结果稳定。
  - cross-account/cross-origin 候选为 0。
  - 模型、维度、index hash 变化使旧向量失效。
  - 删除来源后向量不再可用。
  - provider 报错时结果与 R3-1 BM25 一致。
  - 索引中断后能够续建。

  真实 embedding provider 再在同一 R0 查询集比较：

  BM25-only
  dense-only
  hybrid RRF

  观察：

  - Recall@k
  - MRR
  - Precision@k
  - 同义 query 子集
  - SKU/错误码精确 query 子集
  - scope violation
  - p50/p95 query latency
  - 首次索引耗时和增量索引量

  预期不是 dense 全面胜过 BM25，而是：

  - BM25 保住 SKU、错误码、字段名和文档名。
  - Dense 补充同义表达和自然语言。
  - Hybrid 的 Recall@k 优于两者单独运行。
  - scope violation 继续为 0。

  最后仍运行 Shopify Products 真实只读任务，确认 embedding 未配置或失败时，
  页面标题、控件和产品数量与 R3-1 一致。

  ## 推荐选型

  R3-2 初始建议：

  - OpenAI-compatible embedding adapter。
  - 必须显式独立配置。
  - SQLite Float32 BLOB。
  - L2 normalization。
  - 本地精确 cosine scan。
  - RRF k=60 作为可版本化初始值。
  - 后台增量索引。
  - Dense 不可用时 BM25-only。
  - 不接入 sqlite-vec、独立 vector DB 或本地 ONNX 模型。

  开始实现前唯一需要你明确选择的是：使用哪个 embedding endpoint 和 model。
  如果暂时不提供真实 provider，我也可以先完成可替换接口、SQLite 生命周期、
  精确扫描和 RRF，并用确定性 fake provider 验证；但“真实同义语义召回”的最终
  验证仍需要一个实际 embedding 模型。



# R3-3

R3-3 应当被设计成 RRF 与模型注入之间的“精度闸门”：它不再负责找更多候选，
  而是判断现有候选是否真正适用，并允许结果为空。

  用户任务
    → scope 硬过滤
    → BM25 + Dense
    → RRF top-32
    → Rerank
    → 确定性拒绝与限额
    → 少量证据 / 空结果
    → 注入主 Agent

  ## 1. Rerank 解决什么问题

  Embedding 是双编码器：查询和文档分别编码，适合从数千条内容中快速召回，但
  容易把“主题相似”当成“真正适用”。

  例如用户说“把商品从在线商店撤下”，dense 可能同时召回：

  - Archive product
  - Unpublish product
  - Remove sales channel
  - Change product to Draft

  这些候选语义都很接近，但操作含义不同。

  Reranker 会把“查询 +
  单个候选”一起读取，判断候选是否直接支持当前任务。这类 cross-encoder
  的计算量较大，因此只处理 RRF 找出的有限候选。经典 BERT passage reranking
  工作也采用了这种两阶段结构。Passage Re-ranking with BERT
  (https://arxiv.org/abs/1901.04085)

  建议 R3-3 使用 qwen3-rerank。它面向文本语义检索和 RAG，支持单次最多 500
  个候选、每个候选最多 4,000 tokens；我们的 top-32 和 R2 最大约 640-token
  chunk 远低于限制。阿里云百炼 Text Rerank API
  (https://help.aliyun.com/en/model-studio/text-rerank-api)

  不建议直接用主 LLM 做 listwise 排序，因为它：

  - 成本和延迟更高；
  - 输出更难做严格校验；
  - 更容易随提示词和模型版本漂移；
  - 会提前引入 R4 的 retrieval controller 职责。

  ## 2. 输入候选如何构造

  当前 HybridCandidate 不应直接暴露给外部模型。需要构造一个仅供 reranker 使
  用的内部视图：

  interface RerankCandidate {
    unitId: string;
    kind: RetrievalKind;
    text: string;
    lexicalRank?: number;
    denseRank?: number;
    fusedRank: number;
    rrfScore: number;
  }

  不同类型的 text：

   类型                发送给 reranker 的内容
  ━━━━━━━━━━━━━━━━━━  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   site_knowledge      trigger + memory text
  ──────────────────  ────────────────────────────
   working_strategy    trigger + memory text
  ──────────────────  ────────────────────────────
   knowledge           R2 的 contextual indexText
  ──────────────────  ────────────────────────────
   route               goal + path

  不发送：

  - account、origin 等作用域信息；
  - API Key；
  - outcome counters；
  - 浏览器快照；
  - FTS 生成的中文 bigram；
  - SQLite 内部 ID 以外的调试字段。

  Reranker可以读取 contextual prefix，但主 Agent 最终仍只能收到原始正文和出
  处，继续保持 R2 的 evidence boundary。

  ## 3. 候选规模

  当前 MemoryService 在 RRF 阶段就只取 8 条。加入 reranker 后应改成：

  BM25 top-32
  Dense top-32
  → RRF union top-32
  → Rerank all 32
  → 最多选择 4 条 memory

  原因是 reranker 只能重排已有候选，无法找回在 top-8 之前被截断的正确内容。

  初始建议：

  - candidateLimit = 32
  - memory 最多注入 4 条
  - 不为填满 4 条而接受低质量候选
  - 同分时依次使用 fusedRank、unitId，保证重启稳定

  knowledge 和 route 的最终数量策略留给 R3-4，但复用同一 rerank 合同。

  ## 4. 拒绝机制

  RRF 分数不能用于相关性阈值。它只由排名计算：

  1 / (60 + lexicalRank) + 1 / (60 + denseRank)

  一个完全无关的候选只要排在某一路第一，也可能获得较高 RRF 分数。

  Rerank 后采用确定性选择：

  没有候选
    → empty: no_candidates

  reranker 调用失败
    → empty: reranker_unavailable
    → 浏览器任务继续，不注入记忆

  relevance_score < threshold
    → rejected: below_relevance_threshold

  超过注入上限
    → rejected: selection_limit

  至少一条达到阈值
    → selected

  关键原则是：空结果是一等结果，绝不因为 top-k 还有空位而补入低相关候选。

  ### 阈值不能拍脑袋

  qwen3-rerank 返回 0–1 的
  relevance_score，但官方明确说明分数与当前请求相关，不能直接跨请求比较。因
  此 0.5 之类的阈值不能未经验证就当作概率。阿里云百炼 Text Rerank API
  (https://help.aliyun.com/en/model-studio/text-rerank-api)

  即使暂缓完整 Recall@k/MRR 评估，R3-3 仍必须做一条最小阈值校准 trace：

  - R0 正样本必须保留；
  - employee PTO policy 负样本必须返回空；
  - 跨账户候选保持为零；
  - 记录正样本最低分和 hardest negative 最高分；
  - 从两者之间选择一个版本化的初始阈值。

  这不是完整效果测评，而是让“拒绝”有工程依据。

  ## 5. Reranker 故障时怎么降级

  我的建议是 fail-empty，而不是回退到未重排的 RRF top-k：

  Reranker 未启用
    → 保持 R3-2 行为

  Reranker 已启用且正常
    → rerank + rejection

  Reranker 已启用但请求失败
    → 不注入记忆，浏览器任务继续

  理由是没有记忆时，Agent 仍可读取页面并完成任务；注入错误记忆却可能把任务
  带向错误操作。

  它是“检索证据失效”，不是“浏览器任务失败”。

  ## 6. 阶段诊断

  每条候选应保留完整生命周期：

  interface RetrievalCandidateDiagnostic {
    unitId: string;
    kind: RetrievalKind;

    lexicalRank?: number;
    lexicalScore?: number;

    denseRank?: number;
    denseScore?: number;

    fusedRank?: number;
    rrfScore?: number;

    rerankRank?: number;
    rerankScore?: number;

    decision: 'selected' | 'rejected';
    reason:
      | 'below_relevance_threshold'
      | 'selection_limit'
      | 'duplicate_parent';
  }

  每次检索还应保存阶段摘要：

  - lexical、dense、fused、reranked、selected 数量；
  - embedding/reranker 模型与 policy version；
  - 各阶段耗时；
  - 最终状态：selected、empty、reranker_unavailable；
  - 淘汰原因计数。

  诊断中只保存 query hash，不保存用户原始任务文本，也不保存 reranker 输入正
  文。允许作用域外候选进入诊断再删除也不安全：scope 必须在候选生成前完成，
  reranker 永远看不到跨账户内容。

  建议诊断落在 SQLite 的独立派生表中，并设置有限保留数量，例如最近 500 次检
  索，避免无限增长。

  ## 7. 冲突不是 relevance score 能解决的

  Reranker只能判断“相关程度”，不能可靠判断两条规则是否互相矛盾。

  如果两条冲突规则都与查询高度相关，正确行为是：

  - 两条都保留；
  - 诊断标记多个高相关候选；
  - 不让 reranker擅自把“排第一”解释成“事实正确”。

  真正的 support / conflict / sufficiency 判断属于 R4 retrieval
  controller。R3-3 不应假装一个相关性分数能解决事实冲突。

  ## 8. 配置与客户端

  建议使用独立配置：

  RERANK_ENABLED=true
  RERANK_PROVIDER=dashscope
  RERANK_BASE_URL=...
  RERANK_API_KEY=...
  RERANK_MODEL=qwen3-rerank
  RERANK_VERSION=deployment-2026-08
  RERANK_CANDIDATE_LIMIT=32
  RERANK_TIMEOUT_MS=60000

  即使 Key 与 embedding 相同，也要求显式填写，不能静默复用
  EMBEDDING_API_KEY。

  传输层优先复用阿里官方 Node SDK dashscope-sdk-official，其能力范围包含
  reranking；不能自己手写 HTTP transport。DashScope 官方 Node SDK
  (https://github.com/dashscope/dashscope-sdk-nodejs)

  ## 9. 调用缓存

  MemoryService.recallForCurrentPage() 可能在同一任务的多个 round 重复调
  用，因此必须缓存：

  queryHash
  + origin
  + account
  + retrieval index generation
  + reranker policy hash

  相同 key 只调用一次 reranker，避免每轮增加延迟和费用。内存缓存即可，不保
  存原始 query。

  ## 10. 建议实施拆分

  R3-3 可以拆成三个可验证变更：

  1. Reranker adapter 与配置
     接入 qwen3-rerank，完成无敏感输出的真实健康 trace。

  2. Rerank 与拒绝管线
     top-32 → rerank → threshold → top-4/empty；验证正样本、PTO 负样本、故
     障 fail-empty 和缓存。

  3. 阶段诊断
     保存各阶段排名、分数、耗时和淘汰原因；完成 SQLite 重启检查及 Shopify
     只读回归。

  我推荐的最终设计是：qwen3-rerank + top-32 + 版本化阈值 + fail-empty + 最
  多4条 memory + 全阶段元数据诊断。R3-4 再把这套结果合同分别应用到
  knowledge 和 route。  

  # R3-4
  我建议把 R3-4 实现为一个“统一候选管线 + 类型化选择器 + 延迟证据读取”，而
  不是为四种类型各写一套检索逻辑。

  ## 一、总体流程

  用户任务 + 当前 origin/account
          │
          ├─ site_knowledge 候选 8
          ├─ working_strategy 候选 8
          ├─ knowledge chunk 候选 12
          └─ route 候选 4
                  │
            BM25 + Dense + RRF
                  │
          一次 rerank，最多 32 条
                  │
            relevance threshold
                  │
             类型策略选择
          ┌───────┼────────┬───────┐
        site≤2 strategy≤2 knowledge≤3 route≤1
          │          │          │        │
      原始记忆    原始记忆   按 chunk ID   URL +
                           读取原文       landmark

  候选池按类型预留容量非常重要。如果直接让 3,000 条 memory、数百个
  knowledge chunk 和 route 争夺同一个 RRF top-32，数量最多的类型可能在
  rerank 之前就把其他类型挤出去，而 reranker 无法找回已经被截断的候选。

  建议初始候选分配：

   类型                rerank 前候选    最终上限
  ━━━━━━━━━━━━━━━━━━  ━━━━━━━━━━━━━━━  ━━━━━━━━━━
   site_knowledge                  8           2
  ──────────────────  ───────────────  ──────────
   working_strategy                8           2
  ──────────────────  ───────────────  ──────────
   knowledge                      12           3
  ──────────────────  ───────────────  ──────────
   route                           4           1

  总候选正好 32。低于阈值的结果不用于填满配额。

  ## 二、统一检索管线

  R3-3 当前把“rerank 打分”和“最多选择 4 条”绑在了一起。R3-4 需要将其拆开：

  1. retrieveCandidates() 负责 scope、BM25、dense、RRF。
  2. rerankCandidates() 只负责相关性打分和阈值拒绝。
  3. applyTypePolicy() 再按照类型上限选择。
  4. materializeEvidence() 获取可注入的原始证据。

  这样 RERANK_MAX_RESULTS=4 可以继续表示 memory 总上限，避免你修改现
  有 .env；knowledge 和 route 使用各自的代码内策略。

  Embedding query 每个任务只生成一次，四个类型池共享同一个查询向量；所有候
  选合并后只调用一次 reranker。

  ## 三、四种类型的处理

  ### site_knowledge 和 working_strategy

  - 分别最多选择 2 条，总 memory 上限仍为 4。
  - 只有真正被注入的 memory ID 才进入 outcome tracking。
  - 删除实际运行路径中的 store.recall(...最近8条) 回退。
  - embedding 不可用时可以退回 BM25。
  - reranker 已启用但调用失败时继续保持 fail-empty，不恢复最近 8 条。

  这样“最近 8 条”仍可留在底层兼容接口中，但不会再进入真实 MemoryPort 主召回
  路径。

  ### knowledge

  检索阶段只能拿到：

  - chunk ID
  - 文档名
  - source
  - heading path
  - contextual indexText
  - content/index hash

  选择结束后，用 chunk ID 调用现有的：

  TemplateStore.readKnowledgeEvidence(chunkIds)

  它返回不含 indexText 的原始正文，再交给已经存在的
  renderKnowledgeEvidence()。

  还应检查：

  candidate.contentHash === evidence.contentHash

  如果文档在“检索后、读取前”发生变化，就丢弃该 chunk，不回退到旧正文或整篇
  文档。这属于 late materialization：排序用派生数据，模型最终看到来源数据。

  知识证据建议最多 3 个 chunk，并继续受现有 10% knowledge token budget 约
  束。超预算时从排名末尾整块删除，不从 chunk 中间截断。

  现有精确名称 knowledge 工具继续保留，可按名称读取完整文档；自动检索和显式
  读取是两条兼容路径。

  ### route

  bestRoute() 的词重合不再作为主候选生成器。新的流程是：

  1. scope 过滤；
  2. Hybrid + rerank；
  3. 最多保留一条 route；
  4. 检查 route 的 captured origin；
  5. 对当前页面执行现有 checkLandmarks()；
  6. 只有 landmark 通过才调用 renderRoute()。

  也就是说，模型排序只能决定“哪条路线值得验证”，不能决定“路线仍然有效”。

  同一个 route 候选可以在本轮缓存，但 landmark 必须继续按当前页面重新检查。
  页面变化后，缓存的只是候选身份，不是校验结果。

  ### template

  保持现状：

  - 只有 /templateName ... 精确调用；
  - 不写入 sparse/dense 索引；
  - 不进入 reranker；
  - [[knowledge-name]] 仍按精确名称解析；
  - fuzzy query 与 template 名称相似也不能自动启动 template。

  这是重要的权限语义：相似的用户任务不能等价于用户明确调用了一份操作模板。

  ## 四、MemoryPort 如何保持窄边界

  不需要把 BM25、向量或 chunk 暴露给 Kernel。外部接口仍然可以是：

  recallForCurrentPage(request): Promise<string>
  recallRoute(request): Promise<string>

  MemoryService 内部完成：

  typed candidates
  → rerank
  → type policy
  → evidence materialization
  → render
  → string

  Kernel 仍只知道“当前页面相关背景”和“经过页面校验的路线”，符合现有窄边界。

  ## 五、诊断需要补充的最终阶段

  R3-3 已保存 BM25、dense、RRF、rerank 信息。R3-4 再加入类型策略后的原因：

  - selected
  - below_relevance_threshold
  - type_limit
  - knowledge_budget
  - evidence_missing
  - evidence_changed
  - route_origin_mismatch
  - route_landmark_mismatch

  其中 route 的 landmark 诊断可以只保存候选 ID 和原因，不能保存浏览器快照。

  ## 六、五种模式如何公平比较

  R0 manifest 目前有 22 个任务、64 个 query variants。评估应在同一 SQLite
  副本、同一 scope 和同一最终类型上限上完成。

   模式               定义
  ━━━━━━━━━━━━━━━━━  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   current            冻结的旧行为：scope + newest 8；knowledge 无自动
                      chunk
  ─────────────────  ──────────────────────────────────────────────────────
   BM25               只使用 FTS5/BM25
  ─────────────────  ──────────────────────────────────────────────────────
   dense              只使用 cosine ranking
  ─────────────────  ──────────────────────────────────────────────────────
   hybrid             BM25 + dense + RRF
  ─────────────────  ──────────────────────────────────────────────────────
   hybrid + rerank    RRF + qwen3-rerank + threshold + 类型策略

  不要把“当前实现”动态解释为正在修改的代码，否则基线会随着开发移动。

  主要指标：

  - Memory Recall@类型上限
  - Knowledge document hit rate：任一选中 chunk 属于期望文档即命中
  - MRR：首个期望证据排名
  - Precision@k
  - 负样本 empty rate
  - forbidden/scope violation rate
  - stale route injection rate
  - p50/p95 latency
  - embedding 和 rerank 调用次数

  验收条件建议定为：

  - hybrid + rerank 的总体 recall 明确高于 frozen current；
  - MRR/precision 不低于 hybrid；
  - PTO 负样本返回空；
  - scope violation 为 0；
  - stale route 注入为 0；
  - 注入的 knowledge 全部来自 readKnowledgeEvidence()，没有 indexText；
  - template fuzzy retrieval 为 0。

  ## 七、Shopify 最终只读回归

  建议使用一个没有显式文档名的任务，同时覆盖自动 knowledge retrieval 和真实
  页面：

  > Navigate to the Shopify products page. Do not change anything. Report
  > the page heading, visible product-management controls, product count/
  > status mix, and whether Philippines and the UAE can use the 无忧标准渠
  > 道 according to stored knowledge.

  验收时同时检查：

  - 页面结果仍为 Products 页面真实状态；
  - 菲律宾、阿联酋结论来自自动召回的 knowledge chunk；
  - SQLite 诊断显示 memory/knowledge 的最终选择；
  - 没有 route 误注入；
  - 没有写操作或确认卡；
  - npm run typecheck 和 R0 五模式 trace 通过。

  我的推荐默认值就是：site 2 + strategy 2 + knowledge 3 + route 1，候选预留
  为 8 + 8 + 12 + 4，一次 query embedding、一次 rerank。R3 验收通过后再把路
  线图改为 [done]；R5 再处理 catalogue 移除和更复杂的 evidence 去重。
