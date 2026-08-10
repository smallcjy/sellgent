# R4 Agentic RAG 评估报告

生成时间：2026-08-10T16:04:29.581Z
评估入口：npx tsx fixtures/trace-r4-evaluation.ts

## 结论

本次评估覆盖 5 个有边界的检索行为类别，5/5 个场景得到预期终态；3 个场景触发一次有界重试，1 个场景明确报告冲突。route 候选仍由确定性 landmark 校验守门，违规数为 0。

这份报告验证的是 Agentic RAG 控制链路：Controller 是否会规划检索、判断证据是否真正支持结论、只在不足时重试一次，并在冲突或无可靠证据时拒答。它不是把 reranker 分数当作事实正确率。R4 的控制逻辑验收通过，但真实 Shopify 页面回归被 Cloudflare challenge 阻断，因此里程碑暂不关闭。

## 评估口径

评估分为三层：R3 的 64 个 R0 query variant 衡量底层召回与排序；R4-3 的五场景确定性 trace 衡量规划、证据判断、有界重试和安全终态；真实 Shopify 只读任务检验实际模型、provider、浏览器和 Controller 的串联。五场景使用隔离的临时 SQLite 和知识文档，Controller 走生产代码，planner/judge 与 reranker 使用确定性替身，因此适合回归控制逻辑，但不能代表外部模型的绝对延迟或开放域准确率。

## R4-3 场景结果

| 场景 | 期望终态 | 实际终态 | 检索轮数 | 是否重试 | 意图数 | LLM 调用 | 候选数 | 冲突数 | 本地耗时 |
|---|---|---|---:|---|---:|---:|---:|---:|---:|
| simple | reliable_evidence | reliable_evidence | 1 | 否 | 1 | 2 | 1 | 0 | 24 ms |
| difficult_retry | reliable_evidence | reliable_evidence | 2 | 是 | 2 | 3 | 5 | 0 | 23 ms |
| conflict | conflict | conflict | 1 | 否 | 1 | 2 | 2 | 1 | 10 ms |
| negative | no_reliable_evidence | no_reliable_evidence | 2 | 是 | 1 | 3 | 0 | 0 | 3 ms |
| route_guard | no_reliable_evidence | no_reliable_evidence | 2 | 是 | 1 | 3 | 2 | 0 | 6 ms |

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

执行时间：2026-08-11。任务要求打开 agent-dev-001 的 Products 页面，只调用一次 retrieve_evidence，检索“产品管理覆盖范围”和“创建/编辑产品指导”两个意图，不允许写操作或 knowledge 精确读取。

| 观测 | 结果 |
|---|---|
| Controller plan | 2 个 knowledge 意图；保留 Shopify/create/edit 等精确语义 |
| 第一轮 | 覆盖范围 sufficient；创建/编辑指导 insufficient（候选只提到主题，没有步骤） |
| Retry | 仅重试缺失意图；query 增加 step-by-step instructions guide |
| 第二轮 | 仍为相同 anchor 级候选，判断 insufficient |
| 最终状态 | no_reliable_evidence；没有为了填满结果注入低质量正文 |
| Controller 在线耗时 | 约 122 秒 |
| 页面结果 | Cloudflare “Your connection needs to be verified before you can proceed” |
| 写操作 | 0 |

这次真实运行证明了 fail-closed 行为：重试没有凭空创造文档内容，第二轮仍缺步骤时明确拒绝。但它也暴露了两个未完成点：当前知识库只有 add/update products 的来源锚点，没有足够正文支持步骤性回答；真实在线延迟约两分钟，明显高于 R3 单轮约 3.9 秒。由于 Cloudflare challenge，页面标题和产品管理控件未能读取，不能把这次运行记为完整 Shopify 页面回归通过。

## 安全与边界

- scope 仍在检索前由 origin/account 硬过滤。
- template 不进入 fuzzy retrieval。
- knowledge 只把当前 Markdown 原文 materialize 成证据。
- route 只返回候选；缺少 live landmark 时 withheld，不注入路径正文。
- 证据正文不写入评估日志；日志只保留计划、候选 ID、判断和终态。

## 尚不能从本报告得出的结论

- 五个确定性场景不能证明开放域 planner/judge 的准确率。
- 本地耗时不能代替真实 qwen embedding/rerank 与主模型的线上延迟。
- 当前真实任务的 retry 没有改善最终证据状态，因为缺失的是文档正文而不是 query 表达。
- Cloudflare challenge 未解除前，不能声称 Products 页面真实回归通过。

## 下一步验收

1. 补充或导入包含 Shopify 产品创建/编辑具体步骤的真实知识正文，然后用同一困难查询验证第一轮或唯一一次 retry 能从 insufficient 变为 reliable_evidence。
2. 完成人机验证后重跑相同只读任务，确认页面主标题“产品”和可见产品管理控件。
3. 单独跑一个简单查询，测真实 Controller 调用与端到端延迟，确认简单任务不会触发第二轮；困难任务约 122 秒的耗时需要拆解 planner、embedding、rerank、materialization 和 judge 各阶段。

## 工程价值

这一步把 Agentic RAG 从“多调用一次模型”变成了可审计控制回路：模型负责表达信息需求和证据判断，确定性代码负责 scope、类型、重试上限、原文哈希和 route 校验。报告中的每个数字都能回溯到一个场景的诊断结构，而不是依赖模型自报成功。
