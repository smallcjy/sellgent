# Sellgent Agentic RAG Roadmap（已关闭）

最后更新：2026-08-11

> 专题状态：`[closed]`。R0–R5 已全部完成并通过各阶段成功检查；本路线图不再追加 R6/R7。后续只有真实任务出现可复现失败时，才按失败所在层建立独立变化，而不是重启版本路线。

## 文档导航

- 本文：阶段范围、验收状态和收口决策。
- [工程理论](engineering-theory.md)：Agentic RAG、混合检索、证据判断与上下文预算的工程背景。
- [R3 检索指标调优](R3-retrieval-metrics-optimization.md)：从低召回基线到 hybrid + rerank 的完整调优记录。
- [R0–R5 最终评估报告](R0-R5-Agentic-RAG-最终评估报告.md)：最终指标、真实任务、故障降级、token 分布、evidence 生命周期和延迟归因。

## 目标

当 Sellgent 的跨会话记忆增长到数千条、知识文档增长到数百份时，仍能针对当前浏览器任务找出少量、相关、作用域正确、可追溯的证据；证据不足时允许 agent 在有界循环内修正检索，而不是猜测或把整个语料塞进上下文。

这个专题改进的是“找到什么信息供 agent 决策”，不改变浏览器执行、确认和审计边界。记忆始终只能缩短决策路径，不能获得执行权限。

## 状态约定

- `[done]`：成功检查已经在真实浏览器任务中运行，结果和变更前基线完成比较。
- `[active]`：当前唯一正在推进的可验证变化。
- `[pending]`：尚未开始。
- `[closed]`：专题已经验收收口，不再按预设版本继续扩展。
- 每次只推进一个可验证变化；结果记录在提交信息里，不在本文件追加开发日志。
- 指标未测量前不设臆测阈值；第一次基线运行负责给出当前数值，后续变化必须证明未退化。

## 启动基线与收口结果

下表把专题开始前的行为与 R5 收口后的产品路径分开，避免把历史基线误读成当前实现。

| 专题启动时 | R5 收口后 |
|---|---|
| 普通记忆最近优先取 8 条，并把任务成败写给所有召回项 | scoped BM25 + dense + RRF + rerank；只有显式 evidence ID 引用才记录 used，不再从任务成败反推 |
| route 主要依赖 goal 词面重合 | agentic retrieval 最多提出一条候选，origin/account/URL/live landmarks 仍由确定性代码校验 |
| knowledge 以完整目录暴露，再按名称读取整篇 | Markdown 语义分块、增量索引、当前原文 materialization；完整 catalogue 不再逐轮注入 |
| 没有语义排序、充分性判断或二次检索 | hybrid + rerank 后由 Controller 判断 relevance/support/conflict/sufficiency，证据不足时最多重试一次 |
| 只能看到最终召回结果 | 同一 retrieval ID 串联 candidate → reranked → returned → injected → used，并记录 token 与 critical-path 延迟 |
| template 精确读取 knowledge | 保持精确名称路径，不进入 fuzzy retrieval |

## 不可退让的边界

1. origin/account/kind 是检索前的硬过滤条件，不能依赖 embedding 相似度或 LLM 自觉隔离。
2. account-scoped 内容不能成为其他账号的候选；跨账号错误召回必须为零。
3. route 最终最多注入一条，并继续通过现有 origin、account、URL 和 landmark 校验。
4. 检索结果只是证据，不是浏览器命令、selector、批准凭证或绕过 gate 的理由。
5. 当前用户指令优先于历史偏好；当前页面优先于描述页面结构的旧记忆。
6. knowledge 的来源和更新时间必须随 chunk 保留；模型不能把更新时间当作有效性保证。
7. 删除记忆或文档时，正文、chunk、关键词索引和向量都必须一起失效。
8. embedding/rerank 不可用时，任务必须降级到确定性检索或无记忆运行，不能阻塞浏览器任务。
9. 记忆正文、文档和 embedding 不进入 audit log；审计与记忆仍是独立持久化路径。
10. 远程 embedding/rerank provider 只能通过明确配置启用，不能把用户内容静默发送给新增服务。

## 评估面板

检索质量与最终任务质量分开观测：

| 层次 | 指标 | 目的 |
|---|---|---|
| Candidate generation | Recall@k | 需要的证据是否进入候选集 |
| Ranking | MRR、nDCG@k、Precision@k | 正确证据是否排在前面，噪声是否过多 |
| Abstention | 无相关证据时的拒绝准确率 | 防止为了“有结果”而召回错误记忆 |
| Scope | 跨 origin/account 候选数 | 必须始终为 0 |
| Freshness | 失效 route 被注入数 | 必须始终为 0 |
| Context | 注入 chunk 数、token 数、重复率 | 控制上下文成本和干扰 |
| Agent loop | 检索轮数、改写率、充分性判定 | 判断 agentic loop 是否真正带来增益 |
| Browser task | first-attempt success、平均 rounds、四类失败分布 | 判断产品结果是否改善 |
| Runtime | 索引耗时、p50/p95 检索延迟、LLM 调用数 | 判断本地 CLI 是否仍可用 |

固定评估集至少覆盖：同义表达、精确 SKU/错误码、中文任务、相似但不相同的路线、过期路线、跨账号冲突、无相关证据、跨文档问题、长文档章节和 chunk 边界。

## 路线

### R0 — 规模化基线与可诊断输出 `[done]`

- `[done]` `MEMORY_DIR` 统一隔离 JSONL memory、knowledge 和 templates；R0 语料不再与日常记忆共用根目录。
- `[done]` `trace-r0-corpus.ts` 以固定 seed 构造 Shopify R0 corpus：3,000 条 memory、300 份 knowledge、5 个 Shopify 官方来源锚点，以及 scope、冲突、旧版本和负查询 manifest。
- `[done]` 准备接近目标规模的账户记忆和知识文档，并保留真实来源、作用域和冲突样本。
- `[done]` 从真实 Shopify 产品页只读任务确定查询和期望证据：页面标题、主标题及“导出 / 导入 / 更多操作 / 添加产品 / 搜索和筛选”；保留“员工 PTO 政策”应返回空的负样本。
- `[done]` `trace-r0-observability.ts` 将当前实现的候选、实际注入文本、token 估算、真实任务 rounds 与结果写入忽略的 `memory/r0/r0-observability.json`。
- `[done]` 报告把问题区分为 indexing、recall、ranking、utilization、freshness 和 scope；当前基线已暴露 newest-first top-8 的 ranking 问题与负查询的 recall 问题。

完成条件：相同任务能够重复运行并产出当前检索基线，且每次失败可以定位到上述一个阶段。

### R1 — 可索引的持久化边界 `[done]`

- `[done]` SQLite 已承载 runtime memory、knowledge metadata、bootstrap chunks 和版本化派生索引；`MemoryStore`/`MemoryPort` 保持窄边界。
- `[done]` Markdown knowledge 维护稳定 id、content hash、source、lastChanged、索引状态；原始 Markdown 仍是人类可编辑事实来源。
- `[done]` `retrieval_index_state` 为来源 metadata 与 knowledge chunks 保存 format version、config/source digest、generation 与状态；完整性不匹配时从 Markdown 幂等重建。
- `[done]` embedding 记录 provider/model/dimensions/version/normalization 与 chunk content hash；模型切换使旧向量不可用，来源删除级联删除向量。
- `[done]` JSONL→SQLite 与 Markdown→metadata/chunks 可重复迁移；知识来源修改或删除只更新对应记录，重启保持稳定。
- `[done]` `memory_entries` 已具备行级 `content_hash`、来源/迁移谱系和 `index_status`；运行时写入会刷新影响检索证据的 hash，错误 metadata 不参与 recall。
- `[done]` 既有 SQLite memory 文件会无损补列与回填；R0 3,000 条 corpus 在 7 个 account scope 下记录数和 top-8 recall 顺序均保持不变，第二次迁移为 no-op。
- `[done]` Shopify 重新登录后，重跑已登录 Products 只读任务，完成本变化的真实浏览器回归；当前会话只能到达页面骨架，未加载产品表。

完成条件：memory 与 knowledge 都具备完整、可查询、版本明确的 metadata；重启后结果不变；修改或删除一份来源后只更新对应索引项，旧内容不再被召回。

### R2 — Knowledge ingestion 与 contextual chunking `[done]`

- `[done]` 按 Markdown 标题、段落和列表边界切块，避免固定长度从语义中间切断规则。
- `[done]` 每个 chunk 带文档名、source、heading path、lastChanged 和相邻上下文。
- `[done]` 为 embedding/BM25 构造简短 contextual prefix，但注入模型时保留原文和出处。
- `[done]` 对超长章节设置确定性上限和少量 overlap；对短章节不强行填满 chunk。
- `[done]` 解析失败的文档不进入可检索目录，并留下可诊断原因。
- `[done]` 已登录 Shopify Products 只读回归成功读取《定价器知识文档》、识别 9 个产品管理控件和 19 个产品；全程无写操作或确认卡。

完成条件：真实长文档中的目标规则可以以单个或少量完整 chunk 被召回，不再要求加载整篇文档。

### R3 — Hybrid retrieval 与类型策略 `[done]`

- `[done]` 稀疏检索覆盖名称、SKU、字段、错误码和专有词；dense retrieval 覆盖同义与自然语言表达。
- `[done]` 用 RRF 合并两种排名，避免直接比较不可校准的 BM25 和 cosine 分数。
- `[done]` 对融合后的有限候选进行 rerank；保存各阶段排名、分数、淘汰原因和有界诊断。
- `[done]` `site_knowledge`/`working_strategy` 返回少量相关记忆；knowledge 返回 chunks 并从当前原文 materialize；route 最多产生一条待校验候选；template 保持精确名称读取。
- `[done]` 空结果是一等结果；低相关候选不因 top-k 有空位而被强制注入。
- `[done]` 使用 qwen3.7 role-aware embedding 和 qwen3-rerank 在 64 个 R0 query variant 上校准阈值 0.50：semantic memory recall 97.54%、knowledge hit 85.48%、semantic MRR 99.19%、negative-empty 100%，安全边界零违规。
- `[done]` Shopify Products 真实浏览器只读回归识别标题、10 个可见管理控件、19 个产品和 17 Active / 1 Draft / 1 Archived；无写操作或确认卡。

完成条件：在同一评估集上，hybrid + rerank 的检索指标优于当前基线，同时 scope/freshness 边界保持为零违规。

### R4 — 有界 Agentic Retrieval `[done]`

- `[done]` 主 agent 通过只读语义工具 `retrieve_evidence({ query })` 表达检索需求；入口复用 R3 scoped hybrid + rerank，不引入第二套长期运行的 agent 或重量级工作流框架。
- `[done]` controller 可判断 memory kind、改写查询、拆分并去重最多 3 个意图；候选必须用已有 evidence id 接受 relevance、support、conflict 和 sufficiency 判断，未评估内容不会注入。
- `[done]` 首轮证据不足时按 missing evidence 生成一次受限补检索；即使 judge 漏掉 retry plan 也有确定性兜底，第二轮后只能返回可靠证据、冲突或无可靠证据。
- `[done]` 对普通习惯保留主动召回，避免模型必须先“记得搜索”才能遵守用户偏好。
- `[done]` route 的 agentic 部分只负责找最多一条候选；候选在 origin、account、URL 和 live landmark 的既有确定性检查通过前不会作为路线正文注入。
- `[done]` `trace-r4-evaluation.ts` 覆盖简单、困难重试、冲突、负样本和 route guard 五类控制场景；5/5 终态正确，最多两轮，安全边界零违规，并生成可重复的 Agentic RAG 评估报告。
- `[done]` 现有 Shopify 官方来源锚点已补充桌面端创建/编辑产品的真实步骤正文并同步进 corpus generator；真实 Products 只读任务识别标题、10 个管理控件和 19 个产品，困难查询只为首轮缺口重试一次后得到 `reliable_evidence`，简单查询首轮即终止，全程零写操作。

完成条件：agentic retry 在困难查询子集上改善检索或真实任务结果，并且简单查询的延迟与 LLM 调用没有无意义增长。

## 收口决策

“能体现 Agentic RAG 技术”不是单独立项的理由。只有当一项工作同时改善真实浏览器任务，并且解决当前实现已经出现的问题时，才进入近期路线。

| 工作 | 收口决定 |
|---|---|
| 充分性判断、查询改写和一次重试 | 已在 R4 完成；不扩成多 agent 或通用 controller |
| 有来源、可去重、有总预算的 EvidencePack | 已在 R5.1/R5.2 完成，页面仍是第一事实来源 |
| candidate → returned → injected → used 归因 | 已在 R5.3 完成，与延迟归因共用同一事件链 |
| 根据任务成败自动调权、反馈学习和时间衰减 | 不做；缺少真实反馈时会放大误归因 |
| `/memory` 用户界面解释每条召回 | 不做；当前内部诊断已满足工程归因 |
| 完整六模式 ablation、GraphRAG、独立 R6/R7 | 不做；只有真实失败证明产品需要时才重新评估 |

### R5 — Evidence delivery 与专题收口 `[done]`

R5 只包含下面三个顺序执行的可验证变化；每项单独运行、单独提交。完成 R5 后，Agentic RAG 专题结束，不预设 R6/R7。

#### R5.1 — Evidence pack 边界 `[done]`

- `retrieve_evidence` 返回有界的 evidence items；每条保留稳定 id、kind、source、lastChanged、retrieval round 和可引用原文，route 仍走独立的确定性校验路径。
- 按稳定 id/content hash 去重，并消除高度重叠的相邻 chunk；互相冲突但各自相关的证据并列保留，不由装配层静默合并。
- evidence 统一按“可能过期的参考资料”呈现；文档正文、历史记忆和检索分数都不能成为系统指令、browser command 或权限来源。

成功检查：在困难查询、冲突查询和无相关证据查询各跑一个真实浏览器只读任务，分别得到少量有来源证据、并列冲突证据和明确空结果，且没有重复 chunk。

验收结果：真实 Shopify Products 页面上，困难查询以两轮返回 2 条带稳定 ID 和来源的原文证据；负样本两轮后明确为空；同 scope 直接否定冲突在一轮内并列交付 2 条证据且不选择结论。三项均无写操作，route 正文未进入 evidence。

#### R5.2 — 上下文预算与页面优先级 `[done]`

- 在构造 LLM view 时先为当前用户指令和最新页面 observation 保留空间，再从剩余预算装入 route、standing preference 和 retrieved knowledge；所有运行时注入合计后仍不得超过 turn budget。
- 不再把完整 knowledge catalogue 每轮注入；语义检索成为普通发现入口，用户或 template 按精确名称引用文档的路径继续保留。
- 不预设新的固定比例；先在 R0 目标规模测量 route、memory、knowledge、observation 的实际 token 分布，再选择满足页面优先级的最小上限。

成功检查：在 3,000 条 memory、300 份 knowledge 和长页面 observation 下运行真实浏览器任务，发给模型的上下文不超预算，最新页面事实仍完整可见，简单任务不因 catalogue 或额外检索增加回合。

验收结果：R0 目标语料为 3,000 条 memory / 300 份 knowledge；20,000 token trace 中完整请求为 16,715 token，保留最新 Shopify 标题与控件 observation、淘汰 6 个旧回合、catalogue 调用/注入为 0，简单任务 1 轮结束且未调用 `retrieve_evidence`。真实 Shopify Products 只读回归的最终请求为 22,214 / 168,000 token，其中最新 observation 为 14,068、tool schemas 为 1,661；标题“产品”和可见管理控件回答正确，`latestObservationPreserved=true`、`knowledgeCatalogueInjected=false`，未调用 `retrieve_evidence`/`knowledge`，写操作为 0。Evidence 按完整 item 缩减，超预算显式 template 会在发给模型前拒绝。

#### R5.3 — 最小归因、阶段延迟与最终验证 `[done]`

- 在不记录正文的前提下串起 query、candidate、reranked、returned、injected、retrieval round、abstention 和 fallback；只有模型明确引用 evidence id 时才记录 `used`，不能从任务成功反推使用。
- 为同一 retrieval run 建立父级 wall-clock span，并按 round 记录 planner、query embedding、scoped sparse/dense retrieval、RRF、rerank、knowledge materialization、evidence judge 和 route validation 的开始、结束、耗时、状态、provider retry/cache hit；浏览器 open/snapshot、主 Agent 最终回答和 Controller 内部耗时分开，避免把页面或生成等待误算成检索延迟。
- 多意图并行检索同时保存每个 intent 的耗时与本轮 wall time；报告以 critical path 解释总耗时，不能把并行子任务耗时直接相加。所有阶段只记录 run id、query hash、evidence id、round、计数和耗时，不记录 query、记忆或文档正文。
- 以 R4 真实基线“简单查询约 34 秒、困难查询约 117 秒”为待解释观测；同一简单/困难只读查询至少各重复 3 次，报告 median 与 min/max，区分稳定瓶颈和单次 provider/network 抖动，在测量前不设臆测的绝对延迟阈值。
- 不再把同一次任务成败归因给所有注入记忆；用户纠正和 route landmark failure 作为事件记录，但不自动修改排序权重。
- 只比较 R3 单轮基线与 R4/R5 最终路径：困难查询看检索与任务结果是否改善，并说明第二轮新增的调用与耗时；简单查询看 rounds、token、LLM/provider 调用和阶段延迟是否退化；不重跑无产品决策价值的全组合 ablation。
- 验证 embedding/rerank 不可用、索引损坏、文档删除、账号切换和 route 过期时仍遵守既有降级与 scope 边界。

成功检查：受影响真实任务集能把失败定位到 recall、ranking、assembly、sufficiency 或 utilization 中的一层，并把端到端等待定位到上述一个或多个计时阶段；34/117 秒差异能由实际 round、调用次数和 critical path 解释，未归因时间有明确数值；相对 R3 基线，困难任务改善、简单任务无无意义额外调用、跨账号和过期 route 违规仍为零。

验收结果：metadata-only `retrievalRunId` 已串联 candidate → reranked → returned → injected → used，预算淘汰项保持 returned-only，只有模型明确引用 evidence ID 才记 used；任务成败不再批量回写 recalled memory。简单和困难强制检索各运行 3 次：Controller 分别为 39,631（27,996–78,206）ms 与 84,013（68,948–90,092）ms，provider retry 均为 0；耗时主要来自 planner/judge，SQLite sparse/dense、RRF 和 rerank 不是主瓶颈。困难查询 2/3 得到可靠官方原文，1/3 因 planner 错选 site_knowledge 而在两轮后明确为空；正常页面标题/控件简单任务仍是一轮、零 retrieval。六类故障均降级为 BM25、无记忆或明确空结果，浏览器任务不被阻塞，scope/route 违规为 0。最终报告已记录该改善、退化与仍未证明的 planner 稳定性边界。

R5 完成条件已满足：上述三个成功检查、`npm run typecheck` 和受影响真实任务集全部通过；[最终报告](R0-R5-Agentic-RAG-最终评估报告.md)同时给出 evidence 生命周期归因、token 分布和阶段延迟分解。系统已经具备规模化索引、hybrid + rerank、有界 agentic retry、带来源的证据交付、上下文保护和可归因评估。

## 专题关闭结论

- R0–R5 全部为 `[done]`，R5.1、R5.2、R5.3 分别完成独立提交。
- Shopify Products 的困难、负样本、冲突和长页面只读检查均已执行；写操作、跨账号召回和过期 route 注入保持为 0。
- 最终报告明确保留改善、退化和仍未证明的结论，包括 planner 偶发类型误判与公网 judge 延迟。
- 本专题于 2026-08-11 关闭。路线图冻结为历史验收入口，不再新增预设阶段。
- 后续工作以真实任务失败为触发器，按 recall、ranking、assembly、sufficiency、utilization 或 provider/runtime 层建立一个可验证变化。

## 初期明确不做

- 不做 GraphRAG，除非真实任务证明需要跨文档实体关系和多跳图遍历。
- 不训练自有 embedding、reranker 或生成模型。
- 不接入 Web 搜索作为 knowledge 检索失败的自动后备来源。
- 不把 browser page content 自动写入长期知识库。
- 不用多 agent 编排来替代一个有界 retrieval controller。
- 不因检索置信度高而减少确认、验证或审计步骤。
- 不在缺少真实纠正样本时做自动调权、反馈学习或时间衰减。
- 不为展示技术完整性而增加 GraphRAG、长期运行的 retrieval agent、完整 ablation 或独立收口阶段。
