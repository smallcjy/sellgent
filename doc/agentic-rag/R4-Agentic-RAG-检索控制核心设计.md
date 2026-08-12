# Agentic RAG 检索设计

立一个受确定性代码约束的：

  Planner → Retriever → Evidence Judge → 最多一次 Replan → Finalize

LLM负责理解语义、拆分意图和判断证据；代码负责 scope、上限、去重、原文校
  验、route 校验和停止条件。这样才是 Agentic Retrieval，而不是无限循环的“模
  型觉得不够就继续搜”。

  ## 一、整体架构

  建议保留现有工具入口不变：

  {
    "query": "需要查找的证据"
  }

  retrieve_evidence 内部升级为：

  1. 确定性代码解析当前 origin/account
  2. Planner 生成结构化 RetrievalPlan
  3. 代码校验、裁剪和去重计划
  4. 按 intent 调用现有 R3 hybrid + rerank
  5. 从当前 Markdown 重新 materialize knowledge 原文
  6. Evidence Judge 判断 relevance/support/conflict/sufficiency
  7. sufficient → 返回可靠证据
  8. conflict → 返回冲突证据
  9. insufficient → 根据 Judge 给出的缺失点最多重试一次
  10. 第二轮结束后强制停止

  第二轮后只有三个出口：

  reliable_evidence
  conflict
  no_reliable_evidence

  不存在第三轮，也不存在“再试一下也许能找到”的隐式路径。

  ———

  # 二、Controller 应该是什么

  Controller 不应该成为第二个拥有会话、浏览器和工具循环的 Agent。

  它是 MemoryService 后面的一个短生命周期、有固定输入输出的语义控制器：

  主 Agent
    └─ retrieve_evidence({ query })
         └─ Retrieval Controller
              ├─ plan()
              ├─ execute R3 retrieval
              ├─ assess()
              ├─ optional retry
              └─ finalize()

  Controller：

  - 没有独立对话历史；
  - 不能操作浏览器；
  - 不能修改 SQLite；
  - 不能自己决定继续循环；
  - 不能绕过 scope；
  - 不能直接输出事实答案；
  - 只能输出结构化计划、证据判断和引用的 evidence ID。

  这体现的是“LLM 做语义判断，代码拥有控制流”。

  ———

  # 三、查询规划的数据结构

  建议 Planner 输出类似以下结构：

  interface RetrievalPlan {
    version: 'retrieval-plan-v1';
    intents: RetrievalIntent[];
  }

  interface RetrievalIntent {
    intentId: string;
    question: string;
    query: string;
    kinds: RetrievalKind[];
    exactTerms: string[];
    requiredEvidence: string;
    rewriteReason:
      | 'identity'
      | 'synonym_expansion'
      | 'colloquial_normalization'
      | 'intent_split';
  }

  type RetrievalKind =
    | 'site_knowledge'
    | 'working_strategy'
    | 'knowledge'
    | 'route';

  例如用户检索需求：

  > 查一下 UAE 能不能走无忧标准渠道，以及我们这个账户报价时通常怎么处理不支
  > 持的国家。

  Planner 可以生成：

  {
    "version": "retrieval-plan-v1",
    "intents": [
      {
        "intentId": "intent-1",
        "question": "Whether UAE supports the 无忧标准渠道",
        "query": "UAE United Arab Emirates 阿联酋 无忧标准渠道 支持 国家物
        流资费",
        "kinds": ["knowledge"],
        "exactTerms": ["UAE", "无忧标准渠道"],
        "requiredEvidence": "An explicit support rule or a rate-table
        interpretation for UAE",
        "rewriteReason": "synonym_expansion"
      },
      {
        "intentId": "intent-2",
        "question": "How this account handles unsupported destination
        countries",
        "query": "不支持国家 报价 跳过 标记 账户习惯",
        "kinds": ["working_strategy", "knowledge"],
        "exactTerms": [],
        "requiredEvidence": "An account preference or documented handling
        rule",
        "rewriteReason": "intent_split"
      }
    ]
  }

  ## 为什么要有 requiredEvidence

  仅有查询文本还不足以判断“搜到的内容是否够用”。

  Planner 同时声明：

  > 什么样的证据才足以解决这个 intent。

  Evidence Judge 才能回答：

  - 找到了同主题内容；
  - 还是找到了真正能够支持结论的内容；
  - 还缺少什么。

  这相当于先为检索建立一个小型验收标准。

  ———

  # 四、查询改写如何设计

  ## 1. 原始精确实体不能被改掉

  SKU、产品名、错误码、字段名等必须进入 exactTerms。

  例如：

  输入：
  Why did SKU SNOW-BOARD-001 get error 422?

  保留：
  SNOW-BOARD-001
  422

  即使 Planner 输出的 query 漏掉了它们，确定性代码也要重新附加：

  product update validation failure 422 SNOW-BOARD-001

  为了防止 Planner 把普通词误认为精确实体：

  - exactTerms 最多 8 个；
  - 每个 exact term 必须能在原始需求中找到；
  - 使用 NFKC 规范化比较；
  - Planner 不得凭空生成 SKU、错误码或产品名。

  ## 2. 改写只能扩展检索表达，不能新增事实

  允许：

  UAE → United Arab Emirates / 阿联酋
  找不到商品 → product search / product not visible

  不允许：

  UAE → unsupported destination

  因为“unsupported”已经是待验证的事实，不能由查询改写提前写进结论。

  ## 3. 口语转换成检索语言

  例如：

  “这个地方以前怎么弄来着”

  可以改写为：

  Shopify product editing workflow, previous working strategy, page
  behavior

  但仍要保留用户原始意图，不应把口语需求改造成某个具体答案。

  ———

  # 五、多意图拆分

  多意图任务必须拆分，否则一个宽查询很容易让强势意图淹没其他意图。

  例如：

  > 查看产品页有哪些操作，再根据定价规则判断菲律宾和 UAE 是否支持，并告诉我
  > 这个账户遇到不支持国家时怎么处理。

  可能包含：

  1. 当前页面事实；
  2. 知识文档规则；
  3. 账户工作习惯。

  不过当前页面事实应由浏览器观察解决，不能让旧记忆代替页面。Controller 只处
  理需要检索的部分：

  intent-1: Philippines/UAE support rule
  intent-2: account handling preference

  ## 建议的硬上限

  每次最多 3 个 intent
  每个 intent 第一轮最多 1 个查询
  每轮查询总数最多 3
  总检索轮数最多 2
  整个 Controller 最多 6 个子查询

  三个 intent 足以覆盖浏览器任务里常见的：

  - 页面/site 规则；
  - 账户习惯；
  - 业务知识或 route。

  超过三个通常意味着主 Agent 一次塞入了过大的复合任务，继续拆分会造成查询爆
  炸和候选失控。

  ———

  # 六、查询去重

  去重不能只比较字符串完全相等。

  以下查询本质相同：

  UAE 无忧标准渠道支持吗
  阿联酋是否支持无忧标准物流渠道
  United Arab Emirates 无忧标准渠道

  建议分两步：

  ## 完全重复

  对 query 做：

  - Unicode NFKC；
  - 小写；
  - 合并空格；
  - 去除无意义标点。

  规范化结果相同就直接合并，同时合并它们的 kinds。

  ## 近似重复

  使用检索 tokenizer 产生：

  - 英文/数字 token；
  - 中文字符 bigram；
  - 精确实体 token。

  当两个 query：

  - token Jaccard 相似度高于约 0.85；
  - exact terms 一致或兼容；
  - intent 目标相同；

  就合并。

  没有必要再调用 embedding 做 query 去重。最多只有三个 intent，确定性的词项
  比较更便宜、更稳定，也更容易解释。

  ———

  # 七、第一轮检索如何执行

  每个 intent 独立检索，因为一个复合查询统一 rerank 很容易牺牲次要意图。

  intent-1 query
    → scoped BM25 + dense
    → RRF
    → rerank

  intent-2 query
    → scoped BM25 + dense
    → RRF
    → rerank

  然后：

  - 按稳定 unitId 去重；
  - 相同 knowledge chunk 只保留一份；
  - 相同 memory ID 只保留一份；
  - 总候选量仍受现有 candidateLimit 约束；
  - 不能因为有三个 intent 就把 32 个候选扩张成 96 个。

  候选预算应按 intent 分配，而不是每个 intent 都拿完整预算。

  例如总预算 32：

  1 intent  → 32
  2 intents → 16 + 16
  3 intents → 11 + 11 + 10

  最终每个 intent 独立保留少量候选，这可以维持多意图覆盖。

  ———

  # 八、Evidence Judge 看什么

  Judge 必须看到的是“原始证据”，不是 R2 的 contextual prefix。

  对于 knowledge：

  R3 candidate
    → knowledgeChunkId
    → readKnowledgeEvidence()
    → 校验 contentHash
    → 当前 Markdown 原文
    → Judge

  不能把这些内容交给 Judge：

  - embedding contextual prefix；
  - BM25 辅助关键词；
  - retrievalText；
  - 旧版 chunk body；
  - 已被 source 修改后的历史文本。

  对 memory 则使用当前 SQLite 行的真实文本和 metadata。

  建议统一为：

  interface EvidenceItem {
    evidenceId: string;
    kind: RetrievalKind;
    text: string;
    source: string;
    lastChanged?: string;
    headingPath?: string[];
    contentHash: string;
  }

  Judge 只能引用 evidenceId，不能自己复制或改写证据成为新的“证据”。

  ———

  # 九、四种证据判断如何定义

  ## Relevance：是否在谈这件事

  建议使用分类而不是主观的 0～1 分数：

  direct
  partial
  irrelevant

  例如：

  Query：

  > UAE 是否支持无忧标准渠道？

  候选：

  > 无忧标准渠道适用于多个国家。

  这是 partial，不是 direct。

  它谈到了渠道，但没有回答 UAE。

  ## Support：是否支持某个结论

  建议使用：

  supports
  contradicts
  mentions_only
  not_applicable

  例如：

  > UAE 的资费栏为空，空白表示不支持。

  对“UAE 不支持”是 supports。

  > 该表包含 UAE。

  只是 mentions_only。

  它证明 UAE 出现在表里，但没有证明渠道是否可用。

  ## Conflict：是否存在不可同时成立的证据

  Conflict 必须：

  - 指向至少两个真实 evidence ID；
  - 说明冲突的具体 claim；
  - 判断它们是否处于相同 scope 和时间语境。

  例如：

  {
    "claim": "UAE can use the standard shipping channel",
    "evidenceIds": ["evidence-3", "evidence-7"],
    "reason": "One document marks blank rates as unsupported while another
    explicitly lists UAE as supported."
  }

  以下情况不一定算冲突：

  - 一个说全平台规则，另一个说特定账户偏好；
  - 一个是 2024 年规则，另一个明确是 2026 年更新；
  - 一个描述页面结构，当前页面已经显示不同结构。

  Controller 不能仅因为文字不同就制造冲突。

  ## Sufficiency：现有证据是否足够完成任务

  Sufficiency 是 intent 级别的判断：

  sufficient
  insufficient
  conflict

  整体任务只有在每个必要 intent 都 sufficient 时才能返回
  reliable_evidence。

  如果任意 intent 存在未解决冲突，整体返回 conflict。

  如果没有冲突但至少一个必要 intent 证据不足，进入 retry 或最终返回
  no_reliable_evidence。

  ———

  # 十、Judge 的结构化输出

  建议：

  interface EvidenceAssessment {
    status: 'sufficient' | 'insufficient' | 'conflict';
    intents: IntentAssessment[];
    conflicts: EvidenceConflict[];
    retryPlan?: RetryPlan;
  }

  interface IntentAssessment {
    intentId: string;
    evidence: Array<{
      evidenceId: string;
      relevance: 'direct' | 'partial' | 'irrelevant';
      support:
        | 'supports'
        | 'contradicts'
        | 'mentions_only'
        | 'not_applicable';
      reason: string;
    }>;
    sufficiency: 'sufficient' | 'insufficient' | 'conflict';
    selectedEvidenceIds: string[];
    missingEvidence: string[];
  }

  确定性校验必须保证：

  - 所有 intentId 来自当前 plan；
  - 所有 evidenceId 来自当前候选集合；
  - selectedEvidenceIds 不能引用不存在的内容；
  - conflict 至少引用两个候选；
  - reason 和 missingEvidence 有长度上限；
  - 模型不能通过 JSON 输出创造第五种状态。

  Judge 不是回答问题，而是在给证据做标注。

  ———

  # 十一、有界重试

  第一轮只有在以下条件都满足时才能 retry：

  assessment.status === insufficient
  并且 retryPlan 有有效查询
  并且还没有执行过 retry
  并且新查询与第一轮不是重复查询

  第一轮 Judge 同时给出：

  - 缺失了什么；
  - 为什么第一轮不够；
  - 第二轮应搜索什么；
  - 第二轮需要哪些 kinds。

  例如：

  {
    "reason": "The first round found general channel rules but no UAE-
    specific row interpretation.",
    "queries": [
      {
        "query": "UAE United Arab Emirates blank shipping rate
        unsupported",
        "kinds": ["knowledge"],
        "exactTerms": ["UAE"]
      }
    ]
  }

  这意味着不需要为了 retry 再调用一次 Planner。

  ## LLM 调用上限

  建议固定为：

  Planner：1 次
  第一轮 Judge：1 次
  第二轮 Judge：最多 1 次

  困难查询最多 3 次 Controller LLM 调用

  Retry query 由第一次 Judge 产生，因此不会出现：

  Judge → Replanner → Retrieval → Judge

  额外再多一次 Replanner 的情况。

  ## 第二轮如何判断

  第二轮检索后，把第一轮和第二轮有效证据合并：

  round-1 evidence
  +
  round-2 new evidence
  → stable ID/contentHash 去重
  → final Judge

  第二次 Judge 不再拥有 retryPlan 权限。即使它输出 retry，代码也直接忽略。

  这样“禁止第三轮”是代码结构，而不是 prompt 里的一句愿望。

  ———

  # 十二、失败与降级策略

  ## Planner 输出无效

  安全降级到 identity plan：

  query = 原始 query
  kinds = site_knowledge + working_strategy + knowledge
  intents = 1

  仍然经过 Evidence Judge。

  Planner 失败不应该让整个浏览器任务失败。

  ## Judge 输出无效或服务不可用

  返回：

  no_reliable_evidence
  reason: evidence evaluation unavailable

  不能把未经 support/conflict 判断的候选伪装成可靠证据。

  ## Reranker 不可用

  沿用 R3 当前策略：

  - 不强行使用低质量候选；
  - 返回空结果或 unavailable；
  - 不为了填满 evidence pack 回退到任意 top-k。

  ## 重试查询与第一轮相同

  不执行第二轮，直接返回 no_reliable_evidence。

  重复查询不会产生新信息，只会增加延迟和费用。

  ———

  # 十三、类型安全策略

  ## site_knowledge

  - 只能匹配当前 origin；
  - 少量返回；
  - 页面结构与当前浏览器冲突时，当前页面优先。

  ## working_strategy

  - 必须有已识别 account；
  - origin 和 account 同时匹配；
  - 保留主动召回；
  - 即使主 Agent 没调用 retrieve_evidence，用户习惯仍然生效。

  ## knowledge

  - 返回的是 chunk；
  - Judge 和主 Agent 最终看到的是重新读取的 Markdown 原文；
  - contentHash 不匹配就丢弃；
  - contextual prefix 永远不能进入证据。

  ## route

  Controller 只选出最多一个候选。

  之后仍必须由代码验证：

  account
  → origin
  → captured URL
  → current URL
  → landmarks

  只有全部通过后才能调用 renderRoute()。

  LLM 不能通过：

  {"kind":"route","trusted":true}

  这样的输出让 route 获得信任。

  ## template

  template 不应只是 prompt 中写“不要搜索”，而应该从 RetrievalKind 类型中完
  全不存在。

  也就是说 Planner 即使输出：

  {"kinds":["template"]}

  也会在 schema 校验阶段被拒绝。

  这叫让不允许的状态难以表达。

  ———

  # 十四、最终工具结果

  主 Agent 不应该收到 Planner 和 Judge 的内部长篇推理。

  工具结果保持简洁，例如：

  Retrieval outcome: reliable_evidence
  Rounds: 2

  Evidence:
  - pricing-reference / 国家物流资费
    Source: ...
    Last changed: ...
    [original chunk body]

  冲突时：

  Retrieval outcome: conflict
  Rounds: 1

  Conflicting claim:
  Whether UAE can use the standard channel

  Evidence A:
  ...

  Evidence B:
  ...

  没有可靠证据时：

  Retrieval outcome: no_reliable_evidence
  Rounds: 2
  Missing:
  - An explicit UAE-specific support rule

  所有运行时文本仍然使用英文，符合 Sellgent 的产品约束。

  ———

  # 十五、诊断设计

  R4 需要最小但完整的 controller trace，不提前建设 R6 的反馈系统。

  建议每次调用产生：

  interface RetrievalControllerDiagnostic {
    requestHash: string;
    rounds: 1 | 2;
    plan: {
      intents: ...;
      deduplicatedQueries: ...;
      rejectedQueries: ...;
    };
    retrievalRounds: Array<{
      queryIds: string[];
      kinds: RetrievalKind[];
      candidateIds: string[];
      selectedIds: string[];
      durationsMs: ...;
    }>;
    assessments: Array<{
      relevance: ...;
      support: ...;
      conflicts: ...;
      sufficiency: ...;
      missingEvidence: ...;
    }>;
    retry: {
      attempted: boolean;
      reason: string;
    };
    finalStatus:
      | 'reliable_evidence'
      | 'conflict'
      | 'no_reliable_evidence';
  }

  生产持久化诊断建议保存 query hash、ID、kind、分数、状态和耗时，不保存完整
  用户 query 或知识正文，避免日志成为另一个敏感数据副本。

  R0 trace fixture可以保留 query ID 与可读计划，方便面试演示。

  ———

  # 十六、这部分体现的 Agent 工程知识

   工程知识                             在 Sellgent 中的体现
  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   Planner–Executor–Evaluator           Planner 生成计划，R3 执行检索，
                                        Judge 评价证据
  ───────────────────────────────────  ────────────────────────────────────
   Semantic routing                     根据需求选择 memory kind，而不是搜
                                        索全部数据
  ───────────────────────────────────  ────────────────────────────────────
   Query transformation                 同义词扩展、口语规范化、精确实体保
                                        留
  ───────────────────────────────────  ────────────────────────────────────
   Task decomposition                   将复合需求拆成最多三个独立 intent
  ───────────────────────────────────  ────────────────────────────────────
   Adaptive retrieval                   只有证据不足才执行第二轮
  ───────────────────────────────────  ────────────────────────────────────
   Bounded agency                       最大两轮、最大三个 intent、禁止第
                                        三轮
  ───────────────────────────────────  ────────────────────────────────────
   Grounding                            Judge 和主 Agent 只能引用真实
                                        evidence ID
  ───────────────────────────────────  ────────────────────────────────────
   Entailment vs similarity             rerank 判断相似，Judge 判断是否支
                                        持结论
  ───────────────────────────────────  ────────────────────────────────────
   Conflict-aware RAG                   冲突证据并列返回，不用排名静默决定
                                        真相
  ───────────────────────────────────  ────────────────────────────────────
   Abstention                           找不到充分证据时明确返回无可靠证据
  ───────────────────────────────────  ────────────────────────────────────
   Deterministic safety envelope        scope、上限、去重、route、hash 由
                                        代码控制
  ───────────────────────────────────  ────────────────────────────────────
   Late materialization                 knowledge 命中后才重新读取当前
                                        Markdown 原文
  ───────────────────────────────────  ────────────────────────────────────
   Typed intermediate representation    Plan、Assessment、Outcome 都是受限
                                        结构
  ───────────────────────────────────  ────────────────────────────────────
   Fail-closed validation               无效 Judge 输出不会变成可靠证据
  ───────────────────────────────────  ────────────────────────────────────
   Observability                        每轮计划、候选、判断和停止原因均可
                                        追踪
  ───────────────────────────────────  ────────────────────────────────────
   Cost control                         查询数、候选数、LLM 次数和重试次数
                                        都有硬上限

  最重要的面试表达可以概括为：

  > Reranker 解决“哪段文字与查询更相似”，Retrieval Controller 解决“这些证据
  > 是否真的足以支持 Agent 下一步决策”。我让 LLM处理语义不确定性，但把
  > scope、引用合法性、route 信任和循环终止留给确定性代码。

  ———

  # 十七、建议冻结的默认参数

  MAX_INTENTS=3
  MAX_RETRIEVAL_ROUNDS=2
  MAX_QUERIES_PER_ROUND=3
  MAX_TOTAL_SUBQUERIES=6
  MAX_EXACT_TERMS=8
  MAX_CONTROLLER_CANDIDATES=32
  MAX_CONTROLLER_LLM_CALLS=3
  NEAR_DUPLICATE_QUERY_THRESHOLD=0.85

  这些不是模型建议值，而是代码硬限制。

  R4-2 实施时，我建议把成功检查收敛为：

  > 通过 npm start 执行一个真实 Shopify 多意图只读任务，trace 显示结构化
  > plan、首轮证据判断和恰好一次有效 retry，最终返回可靠证据、冲突或无可靠
  > 证据；总轮数不超过 2，template 从未进入候选，route 未经 origin/account/
  > landmark 校验不得注入，knowledge evidence 均来自当前 Markdown 且 npm
  > run typecheck 与 R3 targeted trace 通过。