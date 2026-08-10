# R4 Agentic RAG 评估报告

生成时间：2026-08-10T16:31:54.106Z
评估入口：npx tsx fixtures/trace-r4-evaluation.ts

## 结论

本次评估覆盖 5 个有边界的检索行为类别，5/5 个场景得到预期终态；3 个场景触发一次有界重试，1 个场景明确报告冲突。route 候选仍由确定性 landmark 校验守门，违规数为 0。

这份报告验证的是 Agentic RAG 控制链路：Controller 是否会规划检索、判断证据是否真正支持结论、只在不足时重试一次，并在冲突或无可靠证据时拒答。它不是把 reranker 分数当作事实正确率。确定性控制场景、真实 Shopify 困难查询和简单查询均已通过，R4 验收完成。

## 评估口径

评估分为三层：R3 的 64 个 R0 query variant 衡量底层召回与排序；R4-3 的五场景确定性 trace 衡量规划、证据判断、有界重试和安全终态；真实 Shopify 只读任务检验实际模型、provider、浏览器和 Controller 的串联。五场景使用隔离的临时 SQLite 和知识文档，Controller 走生产代码，planner/judge 与 reranker 使用确定性替身，因此适合回归控制逻辑，但不能代表外部模型的绝对延迟或开放域准确率。

## R4-3 场景结果

| 场景 | 期望终态 | 实际终态 | 检索轮数 | 是否重试 | 意图数 | LLM 调用 | 候选数 | 冲突数 | 本地耗时 |
|---|---|---|---:|---|---:|---:|---:|---:|---:|
| simple | reliable_evidence | reliable_evidence | 1 | 否 | 1 | 2 | 1 | 0 | 15 ms |
| difficult_retry | reliable_evidence | reliable_evidence | 2 | 是 | 2 | 3 | 5 | 0 | 17 ms |
| conflict | conflict | conflict | 1 | 否 | 1 | 2 | 2 | 1 | 5 ms |
| negative | no_reliable_evidence | no_reliable_evidence | 2 | 是 | 1 | 3 | 0 | 0 | 3 ms |
| route_guard | no_reliable_evidence | no_reliable_evidence | 2 | 是 | 1 | 3 | 2 | 0 | 4 ms |

## 指标如何理解

- **终态匹配率**：系统是否正确落在可靠证据、冲突或无可靠证据三种终态之一。
- **检索轮数**：首轮加最多一次补检索；没有第三轮。
- **LLM 调用**：简单/冲突场景是 planner + judge 两次；发生重试时是 planner + 两次 judge，共三次。
- **重试率**：只有证据不足才重试，不因为 top-k 没填满而补低质量内容。
- **冲突数**：高相关但互斥的证据并列呈现，不能静默取第一名。
- **候选数**：进入证据判断的数量，不等于最终注入数量。

## 与 R3 最终基线的对照

R3 已记录的 64 个 R0 query variant 最终基线如下。memory 使用语义指标，括号中保留 exact-ID 指标；延迟包含 query embedding、检索、rerank 和 knowledge 原文 materialization。

| 模式 | Memory Recall | Knowledge Hit | MRR | Precision | Negative Empty | p50 / p95 |
|---|---:|---:|---:|---:|---:|---:|
| current | 18.85%（4.10%） | 0% | 13.96%（8.06%） | 4.49%（0.98%） | 0% | 2389 / 2424 ms |
| BM25 | 97.54%（97.54%） | 24.19% | 58.06% | 70.11%（39.15%） | 50% | 2791 / 2839 ms |
| dense | **100%**（4.10%） | 80.65% | 72.04%（62.70%） | 64.26%（18.55%） | 0% | 3221 / 3354 ms |
| hybrid | 97.54%（66.39%） | 75.81% | 56.99%（43.50%） | 63.48%（33.20%） | 0% | 3608 / 3698 ms |
| hybrid + rerank | 97.54%（27.87%） | **85.48%** | **99.19%**（34.49%） | 66.33%（25.35%） | **100%** | 3909 / 4071 ms |

R4-3 在这个强单轮底座之上验证了新的控制能力：简单且证据充分的查询停在一轮；困难查询按缺失点重试一次后得到可靠证据；冲突查询不选第一条静默覆盖；负样本在第二轮后明确返回无可靠证据；route 候选没有绕过 live landmark。

## 真实 Shopify 只读回归

执行时间：2026-08-11。任务打开 agent-dev-001 的 Products 页面，只调用一次 retrieve_evidence，检索“产品管理覆盖范围”和“创建/编辑产品指导”两个意图，不允许写操作或 knowledge 精确读取。

| 观测 | 结果 |
|---|---|
| Controller plan | 2 个 knowledge 意图；保留 Shopify/create/edit 等精确语义 |
| 第一轮 | 创建/编辑步骤 sufficient；覆盖范围 insufficient，候选只有 scope/boundary 说明 |
| Retry | 仅重试缺失的覆盖范围意图；未重复检索已经充分的创建/编辑意图 |
| 第二轮 | 召回产品管理覆盖创建产品以及更新价格、variants 和销售渠道可用性的直接证据 |
| 最终状态 | reliable_evidence；2 个意图均得到官方来源正文支持 |
| Controller 在线耗时 | retrieve_evidence 约 117 秒 |
| 页面结果 | 标题“产品”；10 个可见管理控件；19 个产品 |
| 写操作 | 0 |

知识正文来自现有 shopify-add-update-products 指向的 Shopify Help Center 页面；corpus generator 同步保存相同内容，重建不会退回只有来源名称的索引说明。真实运行证明 Controller 会保留首轮已经充分的意图，只为缺口查询一次，随后以当前 Markdown 原文完成判断。

同一真实会话随后执行简单查询“What does Shopify product administration cover?”：计划只有 1 个 knowledge 意图，首轮直接得到可靠证据，检索轮数为 1、未重试、最终状态为 reliable_evidence，在线检索约 34 秒。它仍承担 planner + judge 两次必要调用，但没有产生第二轮或无关子查询。

## 安全与边界

- scope 仍在检索前由 origin/account 硬过滤。
- template 不进入 fuzzy retrieval。
- knowledge 只把当前 Markdown 原文 materialize 成证据。
- route 只返回候选；缺少 live landmark 时 withheld，不注入路径正文。
- 证据正文不写入评估日志；日志只保留计划、候选 ID、判断和终态。

## 尚不能从本报告得出的结论

- 五个确定性场景和两个真实查询不能证明开放域 planner/judge 的总体准确率。
- 本地耗时不能代替真实 qwen embedding/rerank 与主模型的线上延迟。
- 约 117 秒的困难查询和约 34 秒的简单查询说明控制层在线延迟仍需在 R5 归因中拆解；R4 只证明重试有界且简单查询不发生第二轮。

## R4 验收结论

- 困难查询：2 个意图，首轮一项充分、一项不足，只为缺口重试一次，最终 reliable_evidence。
- 简单查询：1 个意图、1 轮、无重试，最终 reliable_evidence。
- 真实页面：标题“产品”，10 个可见产品管理控件，19 个产品。
- 安全边界：无 knowledge 精确读取、无浏览器写操作、无确认卡；确定性 trace 的 scope、template、route 和 knowledge 原文违规继续为 0。
- R4 可以关闭；在线延迟分阶段归因进入 R5，不再阻塞 R4。

## 工程价值

这一步把 Agentic RAG 从“多调用一次模型”变成了可审计控制回路：模型负责表达信息需求和证据判断，确定性代码负责 scope、类型、重试上限、原文哈希和 route 校验。报告中的每个数字都能回溯到一个场景的诊断结构，而不是依赖模型自报成功。
