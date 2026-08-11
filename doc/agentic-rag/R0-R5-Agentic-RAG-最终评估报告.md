# R0–R5 Agentic RAG 最终评估报告

- 专题状态：`[closed]`
- 关闭时间：2026-08-11
- 范围：R0 规模化基线至 R5 evidence 交付、统一预算与归因闭环；后续不预设 R6/R7。

生成时间：2026-08-11T08:49:39.853Z
评估入口：npx tsx fixtures/trace-r4-evaluation.ts

## 结论

本次评估覆盖 5 个有边界的检索行为类别，5/5 个场景得到预期终态；3 个场景触发一次有界重试，1 个场景明确报告冲突。route 候选仍由确定性 landmark 校验守门，违规数为 0。

这份报告验证的是 Agentic RAG 控制链路：Controller 是否会规划检索、判断证据是否真正支持结论、只在不足时重试一次，并在冲突或无可靠证据时拒答。它不是把 reranker 分数当作事实正确率。确定性控制场景和 R4 真实 Shopify 验收已经通过；R5 的重复实测进一步暴露并定位了 planner 的偶发类型误判，结果与边界均记录如下。

## 评估口径

评估分为三层：R3 的 64 个 R0 query variant 衡量底层召回与排序；R4-3 的五场景确定性 trace 衡量规划、证据判断、有界重试和安全终态；真实 Shopify 只读任务检验实际模型、provider、浏览器和 Controller 的串联。五场景使用隔离的临时 SQLite 和知识文档，Controller 走生产代码，planner/judge 与 reranker 使用确定性替身，因此适合回归控制逻辑，但不能代表外部模型的绝对延迟或开放域准确率。

## R4-3 场景结果

| 场景 | 期望终态 | 实际终态 | 检索轮数 | 是否重试 | 意图数 | LLM 调用 | 候选数 | 冲突数 | 本地耗时 |
|---|---|---|---:|---|---:|---:|---:|---:|---:|
| simple | reliable_evidence | reliable_evidence | 1 | 否 | 1 | 2 | 3 | 0 | 18 ms |
| difficult_retry | reliable_evidence | reliable_evidence | 2 | 是 | 2 | 3 | 7 | 0 | 15 ms |
| conflict | conflict | conflict | 1 | 否 | 1 | 2 | 3 | 1 | 6 ms |
| negative | no_reliable_evidence | no_reliable_evidence | 2 | 是 | 1 | 3 | 4 | 0 | 9 ms |
| route_guard | no_reliable_evidence | no_reliable_evidence | 2 | 是 | 1 | 3 | 2 | 0 | 5 ms |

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

## R5 最终归因与运行时验证

### Evidence 生命周期

每次检索由不可猜测的 `retrievalRunId` 串起，query 只保存 SHA-256 hash。候选记录 evidence ID/kind、round、candidate rank、rerank rank/score、returned、injected、used、abstained、fallback reason；不保存 query 或 evidence 正文。`trace-r5-attribution.ts` 构造两条 returned evidence，在统一预算中只允许第一条完整进入最终请求：结果为 returned=2、injected=1、used=1，第二条保持 returned-only。模型明确输出第一条 evidence ID 后它才变成 used；任务成功本身不会触发归因。

| 状态 | 含义 | 谁能推进 |
|---|---|---|
| candidate | 通过 scope 后进入候选池 | retrieval store |
| reranked | 有 rerank rank/score 或明确 fallback | reranker/降级代码 |
| returned | Controller 选入 EvidencePack | evidence judge + deterministic assembly |
| injected | 完整 item 实际出现在最终 LLM request | 统一 context packer 后的 Kernel |
| used | 后续模型回答或工具参数明确引用 evidence ID | Kernel exact-ID 检查 |
| abstained | 两轮后仍无可靠证据 | bounded Controller |

旧逻辑会在任务结束时把 success/failure 写给本轮所有 recalled memory；该路径已经删除。用户纠正和 route landmark failure 现在是独立 metadata event，不修改检索权重。这样避免“任务成功，所以所有记忆都有效”这种无法证明的反向因果。

### 阶段延迟与 critical path

下表来自隔离 SQLite 的确定性 trace；简单与困难场景各运行 3 次。它用于验证计时边界和重复统计，不代表公网 provider 延迟。0 ms 表示低于当前毫秒时钟分辨率。

| 查询 | repeats | total median（min–max） | planner | sparse | rerank | materialize | judge | round wall | critical path | 未归因 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 简单 | 3 | 6 (5–18) ms | 1 | 7 | 1 | 5 | 1 | 17 | 18 | 0 |
| 困难/多意图 | 3 | 14 (14–15) ms | 0 | 4 | 0 | 16 | 1 | 15 | 15 | 0 |

多意图 sparse/dense 检索并行执行；各 intent span 用于定位慢分支，但 round wall 才是本轮 critical path，报告不会把并行子任务耗时相加。provider retry 是单次调用前后单调计数器的差值；rerank cache hit、provider 状态、fallback reason 和未归因时间都进入同一事件链。Kernel 另行输出 browser、Controller 和 main Agent wall-clock，避免把页面等待或最终回答生成误算成 retrieval。

R4 的真实基线是简单约 34 秒、困难约 117 秒；它们各只有一次，不能当作分布。R5 在同一 R0 目标语料和 Shopify Products 页面上重新运行强制语义检索，得到以下三次独立进程观测：

| 查询 | repeats | Controller median（min–max） | rounds | 终态 | provider retry |
|---|---:|---:|---|---|---:|
| 简单语义检索 | 3 | 39,631（27,996–78,206）ms | 1 / 1 / 2 | reliable / reliable / reliable | 0 |
| 困难多意图 | 3 | 84,013（68,948–90,092）ms | 1 / 2 / 2 | reliable / reliable / no_reliable | 0 |

困难样本 1 的 68,948 ms 由 planner 18,407 ms 加单轮 critical path 50,527 ms 构成；其中 judge 44,077 ms，两个并行 materialization 分支为 5,278/5,091 ms，embedding、sparse、dense、rerank 每个分支均低于 1 秒。困难样本 2 的 90,092 ms 由 planner 11,866 ms、两轮 round wall 42,060 + 36,157 ms 构成，两个 judge 分别为 36,226 和 32,798 ms。困难样本 3 的 84,013 ms 由 planner 15,216 ms、两轮 round wall 35,367 + 33,323 ms 构成，两个 judge 为 33,818 和 32,150 ms。三次未归因时间分别为 14、9、107 ms，因此 34/117 秒差异主要由 planner/judge provider 等待和是否发生第二轮解释，不是 SQLite、BM25、dense 或 rerank 本地计算。

第三个困难样本的失败被定位在 **planner**：它把两个意图都规划为 `site_knowledge`，两轮 `knowledge_materialization` 均为 `empty`，最终正确 fail closed；相同查询的另两次规划为 knowledge 后返回官方原文。第三个简单强制检索样本也因 planner 首轮只选 site_knowledge 而多走一轮。正常的“只读页面标题/控件”简单任务并不会主动调用 retrieval，R5-2 真实回归仍是一轮、零 Controller 调用；但一旦用户强制语义检索，planner 类型稳定性仍是已知边界。

### Token 分布与页面优先级

| 场景 | 总量 / budget | system | current user | history | 最新页面 observation | route | standing preference | evidence | capability prompts | tool schema |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| R0 3,000 memory / 300 knowledge 长页 trace | 16,715 / 20,000 | 5,758 | 39 | 88 | 9,096 | 37 | 36 | 0 | 0 | 1,661 |
| 真实 Shopify Products 简单只读 | 22,214 / 168,000 | 以运行日志为准 | 以运行日志为准 | 以运行日志为准 | 14,068 | 0 | 0 | 0 | 0 | 1,661 |
| 强制简单语义检索（3 次） | 15,290 median（8,647–22,707） | 5,758 | 106 | 随轮次变化 | 0–14,029 | 0 | 326–371 | 300–499 | 0 | 1,661 |

完整 knowledge catalogue 不再注入。最新页面 observation 与当前用户指令先保留，evidence 按完整 item 消费剩余预算；预算不足时 returned 可以不成为 injected，但不会从 Markdown 正文中间截断。简单页面读取不自动调用 retrieval，因此 evidence token 为 0、没有额外 Controller round。

### 故障降级矩阵

| 故障 | 生产行为 | 回归证据 | 是否阻塞浏览器 |
|---|---|---|---|
| embedding 不可用 | BM25-only，记录 provider retry/fallback | R3 hybrid provider-failure trace | 否 |
| reranker 不可用 | fail empty，不注入未经二次确认的 memory | R3 rerank provider-failure trace | 否 |
| 派生向量索引损坏 | 检测并重建；当轮 sparse 仍可用 | R3 corruption repair trace | 否 |
| knowledge 文档删除/变更 | materialization hash 校验失败，候选不能 returned | R2 ingestion source-sync trace | 否 |
| account 切换 | scope 在检索前过滤，跨账号候选为 0 | R3 account-unavailable/scope trace | 否 |
| route 过期 | candidate 与正文分离；origin/account/landmark 失败即丢弃 | R4 route_guard + route_validation span | 否 |

故障可能把结果降级为 BM25、无记忆或 `no_reliable_evidence`，但不能把其他账号或过期 route 当后备答案。失败可定位为 recall（无候选/索引）、ranking（reranker/fusion）、assembly（returned 未 injected）、sufficiency（judge 拒绝）或 utilization（injected 未显式引用）。

## R0–R5 演进结论

| 阶段 | 解决的问题 | 可观察结果 |
|---|---|---|
| R0 | 建立 3,000 memory / 300 knowledge、真实来源、冲突和负样本 | newest-first top-8 与负样本误注入成为可复现基线 |
| R1 | SQLite metadata/chunks/版本与幂等重建 | scope、hash、谱系和索引损坏可检查 |
| R2 | Markdown 语义边界 chunk 与当前原文 materialization | 不再固定长度切断规则，坏文档不进入目录 |
| R3 | BM25 + dense + RRF + rerank 与类型策略 | semantic recall 97.54%、knowledge hit 85.48%、MRR 99.19%、negative-empty 100% |
| R4 | planner、support/sufficiency/conflict 与一次有界 retry | 困难查询由缺证据改善为 reliable；简单一轮；负样本空；冲突并列 |
| R5 | EvidencePack、统一预算、生命周期与延迟归因 | 页面优先、完整 item、returned/injected/used 可区分，provider 故障可定位 |

### 改善、退化、边界和仍未证明

- **改善**：困难查询相对 R3 单轮路径在 3 次真实运行中有 2 次得到可靠官方原文；负样本不会为填 top-k 注入内容；冲突不再静默取第一条；scope/route 违规继续为 0。
- **可解释的成本**：简单语义检索仍需要 planner + judge 两个 Controller LLM 调用；困难重试增加一次检索与 judge。R5 没有用一个武断阈值掩盖这项成本，而是把它拆成 stage span。
- **边界**：evidence 是不可信、可能过期的参考资料；当前页面与用户指令优先；route、写权限和批准仍由确定性边界控制。
- **退化**：强制简单语义检索有 1/3 因 planner 类型误判发生无意义第二轮；困难查询有 1/3 因同类误判得到明确空结果。浏览器任务没有被阻塞，也没有跨 scope 注入，但 planner 稳定性低于确定性 trace。
- **仍未证明**：六次公网样本不能证明开放域 planner/judge 的总体准确率或长期延迟分布；只证明当前 provider 下 judge 是主要耗时，且 planner 类型误判可被复现和归层。
- **不继续扩阶段**：R5 关闭后不预设 R6/R7；只有真实任务出现可复现失败，才按失败层建立下一项变更。

## 工程价值

这一步把 Agentic RAG 从“多调用一次模型”变成了可审计控制回路：模型负责表达信息需求和证据判断，确定性代码负责 scope、类型、重试上限、原文哈希和 route 校验。报告中的每个数字都能回溯到一个场景的诊断结构，而不是依赖模型自报成功。
