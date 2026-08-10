# Sellgent Agentic RAG Roadmap

最后更新：2026-08-10

## 目标

当 Sellgent 的跨会话记忆增长到数千条、知识文档增长到数百份时，仍能针对当前浏览器任务找出少量、相关、作用域正确、可追溯的证据；证据不足时允许 agent 在有界循环内修正检索，而不是猜测或把整个语料塞进上下文。

这个专题改进的是“找到什么信息供 agent 决策”，不改变浏览器执行、确认和审计边界。记忆始终只能缩短决策路径，不能获得执行权限。

## 进度规则

- `[done]`：成功检查已经在真实浏览器任务中运行，结果和变更前基线完成比较。
- `[active]`：当前唯一正在推进的可验证变化。
- `[pending]`：尚未开始。
- 每次只推进一个可验证变化；结果记录在提交信息里，不在本文件追加开发日志。
- 指标未测量前不设臆测阈值；第一次基线运行负责给出当前数值，后续变化必须证明未退化。

## 当前基线

- `[done]` `site_knowledge` 按 origin 召回，`working_strategy` 按 origin + account 召回。
- `[done]` 普通记忆按最近时间取最多 8 条，并按任务结果累计 success/failure。
- `[done]` route 以任务 goal 的词面重合选出一条候选，再经过 origin、account 和页面 landmark 检查。
- `[done]` knowledge 以 Markdown 文件保存；模型看到完整文档目录后按名称读取整篇文档。
- `[done]` template 可显式引用 knowledge；引用路径受 turn knowledge token budget 限制。
- `[pending]` 与当前任务相关的语义排序。
- `[pending]` knowledge 分块、增量索引、稀疏检索、向量检索和 rerank。
- `[pending]` 检索充分性判断、查询改写、查询拆分和二次检索。
- `[pending]` candidate → retrieved → injected → used 的分阶段归因。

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

### R4 — 有界 Agentic Retrieval `[in progress]`

- `[done]` 主 agent 通过只读语义工具 `retrieve_evidence({ query })` 表达检索需求；入口复用 R3 scoped hybrid + rerank，不引入第二套长期运行的 agent 或重量级工作流框架。
- `[pending]` controller 可判断 memory kind、改写查询、拆分多意图任务，并评价证据的 relevance、support、conflict 和 sufficiency。
- `[pending]` 首轮证据不足时最多再检索一次；第二轮后必须返回 evidence pack 或明确无可靠证据。
- `[done]` 对普通习惯保留主动召回，避免模型必须先“记得搜索”才能遵守用户偏好。
- `[pending]` route 的 agentic 部分只负责找候选；信任和 landmark 检查仍由确定性代码完成。

完成条件：agentic retry 在困难查询子集上改善检索或真实任务结果，并且简单查询的延迟与 LLM 调用没有无意义增长。

### R5 — Evidence assembly 与上下文预算 `[pending]`

- 以 evidence pack 注入少量结果，每条带 id、kind、source、freshness 和可引用文本。
- 去除重复或高度重叠 chunk，优先覆盖不同证据点；冲突内容并列呈现，不静默合并。
- knowledge catalogue 不再每轮完整注入；保留按精确名称读取的显式兼容路径。
- 分开预算 route、standing preference 和 knowledge，不能让文档挤掉当前页面 observation。
- 检索内容以“资料”而非更高权限的系统命令呈现，降低文档内 prompt injection 的权威性。

完成条件：目标规模下每轮 memory context 有稳定上限，相关证据仍完整，页面 observation 不因知识注入被裁剪。

### R6 — 反馈、可观测性与衰减 `[pending]`

- 分别记录 candidate、retrieved、reranked、injected、used 和 task outcome。
- 不再把同一次任务成败无差别归因给所有注入记忆；任务结果只作为弱反馈。
- 记录用户纠正、明确采用、冲突、route landmark failure 和来源变化等更直接信号。
- 只有在积累足够真实数据后才调整排序权重；权重变化必须能回放和比较。
- `/memory` 保持可见、可删，并能解释一条记忆为何被召回或为何失效。

完成条件：任一错误召回都能追溯到候选、排名、充分性或使用阶段，并能从日志复现当时决策输入。

### R7 — 端到端验证与收口 `[pending]`

- 依次比较 current、BM25、dense、hybrid、hybrid + rerank、agentic retry，保留 ablation 结果。
- 在受影响真实任务子集上比较 first-attempt success、rounds、token、延迟和失败分布。
- 验证 embedding/rerank 失败、索引损坏、文档删除、账号切换和 route 过期的降级行为。
- 运行 `npm run typecheck`，并按项目现有规则通过真实浏览器任务满足 trace/task-set 条款。

完成条件：目标规模的真实任务结果优于基线，安全边界零违规，且能够说明每一层复杂度贡献了什么。

## 初期明确不做

- 不做 GraphRAG，除非真实任务证明需要跨文档实体关系和多跳图遍历。
- 不训练自有 embedding、reranker 或生成模型。
- 不接入 Web 搜索作为 knowledge 检索失败的自动后备来源。
- 不把 browser page content 自动写入长期知识库。
- 不用多 agent 编排来替代一个有界 retrieval controller。
- 不因检索置信度高而减少确认、验证或审计步骤。
