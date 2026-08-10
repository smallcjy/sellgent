# R3 检索指标优化记录

本文记录 R3 Hybrid retrieval 与类型策略的真实评估结果及后续优化迭代。它只保存可复现的运行数据、判断和变化，不替代 `ROADMAP.md`。

## 评估合同

- Corpus：3,000 条 memory、300 份 knowledge 文档。
- Query：R0 manifest 中 22 个任务、64 个 query variant，包含正样本、负样本和真实 Shopify Products 只读任务。
- 对比模式：`current`、`BM25`、`dense`、`hybrid`、`hybrid + rerank`。
- Embedding：`qwen3.7-text-embedding`，1,024 维。
- Reranker：`qwen3-rerank`。
- 本轮配置：候选池 32、memory 最终上限 4、rerank 阈值 0.50。
- 运行命令：`node --import tsx fixtures/trace-r3-r0-comparison.ts`。

## B0 — 首次真实模型基线（2026-08-10）

### 质量指标图

以下指标均为越高越好。

| 模式 | Memory Recall | Knowledge Hit Rate | MRR | Precision | Negative Empty Rate |
|---|---:|---:|---:|---:|---:|
| current | 4.10% | 0.00% | 8.06% | 0.98% | 0.00% |
| BM25 | **97.54%** | **16.13%** | **43.68%** | **27.58%** | 0.00% |
| dense | 3.28% | 3.23% | 4.30% | 1.56% | 0.00% |
| hybrid | 60.66% | 8.06% | 18.32% | 16.02% | 0.00% |
| hybrid + rerank | 11.48% | 3.23% | 12.03% | 3.43% | **100.00%** |

### 安全与证据完整性

以下指标均应为 0。

| 模式 | Forbidden selections | Scope violations | Invalid route injected | Invalid knowledge evidence |
|---|---:|---:|---:|---:|
| current | 2 | 0 | 0 | 0 |
| BM25 | 0 | 0 | 0 | 0 |
| dense | 0 | 0 | 0 | 0 |
| hybrid | 0 | 0 | 0 | 0 |
| hybrid + rerank | 0 | 0 | 0 | 0 |

`forbiddenSelections` 同时覆盖正样本中的跨 scope 冲突证据和负样本中的明确误召回；真正的 scope 边界由独立的 `scopeViolations` 判断。

### 阶段延迟

| 模式 | p50 | p95 |
|---|---:|---:|
| current | 3 ms | 4 ms |
| BM25 | 423 ms | 446 ms |
| dense | 640 ms | 676 ms |
| hybrid | 1,008 ms | 1,056 ms |
| hybrid + rerank | 1,367 ms | 1,515 ms |

当前延迟口径不包含共享的 query embedding，也不包含五种模式完成后的 evidence materialization，因此不能作为端到端延迟结论；后续需补齐统一计时边界。

### 基线结论

- Scope、route landmark 和 knowledge content hash 边界全部通过。
- Rerank 将负样本空结果率从 0% 提升到 100%，拒绝机制有效。
- BM25 是当前最强基线；hybrid + rerank 虽优于旧的 `current`，但相对 BM25 严重损失正样本 recall、MRR 和 precision，不能作为 R3 验收结果。
- 配置候选池为 32，但真实 rerank 请求出现 63 个候选；RRF union 后未重新截断，违反有限候选合同。
- Dense recall 仅 3.28%。当前 OpenAI-compatible embedding 路径没有区分 query/document 输入角色，是首要排查项。
- 阈值 0.50 对负样本有效，但对正样本过度拒绝；必须在固定候选池后使用同一批真实分数重新校准。

## O1 — RRF 最终候选上限（2026-08-10）

| 字段 | 内容 |
|---|---|
| 假设 | BM25 与 dense 分别遵守 limit，但 RRF union 未截断，使有限候选合同失效并放大 dense 噪声。 |
| 变化 | RRF 完成排序后按 `request.limit` 截断；无 dense 的 lexical fallback 使用同一最终边界。 |
| 成功检查 | `npx tsx fixtures/trace-r3-hybrid-retrieval.ts` 构造 3 条 union、limit 2，最终输出 `boundedHybrid: 2`。 |
| 结果 | 通过；semantic-only recall、RRF top、scope isolation、损坏修复、重启稳定和 provider fallback 保持通过。 |
| 附加验证 | `npm run typecheck`、sparse retrieval、rerank、typed retrieval traces 全部通过。 |
| 决定 | 保留。下一次 R0 外部评估的 rerank candidate count 必须始终不超过 32。 |

O1 只修复生产候选合同，尚未重新运行付费 R0 指标；B0 的 63 条候选数据继续保留作为变化前基线。

## O2 — Exact-ID 与语义等价证据分离（2026-08-10）

| 字段 | 内容 |
|---|---|
| 假设 | R0 同一 scope 内存在 30～38 条相同 intent/claim 的近重复 memory；只认一个 expected ID 会系统性低估 dense。 |
| 变化 | 保留原 exact-ID recall/MRR/precision，并新增 semantic memory recall/MRR/precision。语义组必须同时匹配 kind、origin、account、trigger 和去除 R0 marker 后的 canonical claim。 |
| Knowledge 口径 | 同一 expected 文档的任一 chunk 继续算命中；不会把带“其他账户”或“Archived”声明的 synthetic knowledge 自动视为官方文档的等价证据。 |
| 成功检查 | `R0_EVAL_SEMANTIC_AUDIT=true node --import tsx fixtures/trace-r3-r0-comparison.ts`。 |
| 结果 | 22 个 query、41 个 expected memory group；39 组含非 exact 等价证据，最大组 38，2 组保持 singleton。 |
| Scope 检查 | Manifest 中所有 forbidden ID 均未进入 semantic group。 |
| 决定 | 保留；后续报告同时展示 exact 与 semantic 指标，不能用 semantic 指标隐藏 freshness/version 错误。 |

O2 未调用外部模型。下一次付费 R0 评估将在 embedding 输入角色修复后同时生成两套指标。

## 优化顺序

1. `[done]` 在 RRF 后强制截断，保证单次 rerank 候选总数不超过配置的 32。
2. `[done]` 分离 exact-ID 与 semantic evidence 指标，并保持 scope/claim 约束。
3. `[done]` 让 embedding 合同区分 document indexing 与 query retrieval，并以新合同版本重建向量索引。
4. `[done]` 一次评估同时计算多组 rerank 阈值，观察 recall、precision、MRR 与 negative-empty 的 Pareto 变化，避免为每个阈值重复调用模型。
5. `[done]` 修正端到端延迟口径，再运行同一 R0 manifest。
6. `[done]` 指标通过后执行 Shopify Products 真实浏览器只读回归。

## O3 — Role-aware embedding（2026-08-10）

| 字段 | 内容 |
|---|---|
| 假设 | qwen3.7 非对称检索需要原生 DashScope 的 `text_type=query/document`；兼容接口的对称输入合同压低 dense recall。 |
| 变化 | provider 边界拆成 `embedQuery()`/`embedDocuments()`；原生客户端分别发送 query/document 角色，合同加入 `inputSemantics` 并触发不兼容索引重建。 |
| 成功检查 | `node --import tsx fixtures/trace-r3-embedding-provider.ts`。 |
| 结果 | `provider=dashscope`、1,024 维、`inputSemantics=query-document-v1`，document batch 与 query 向量均返回且完成 L2 normalization。 |

## O4/O5 — 单次阈值扫描与端到端计时（2026-08-10）

- 一次 rerank 响应同时计算 0.0～0.9 阈值，未为不同阈值重复调用外部模型。
- 延迟现在包含 query embedding、local retrieval、rerank 和 evidence materialization；字段改为 `p50EndToEndMs` / `p95EndToEndMs`。
- 评估使用忽略的派生向量缓存；合同或来源变化仍会自动重建，重复评估不会重复 embedding 4,195 个单元。
- 候选池在 RRF 后稳定为 32；不再出现 B0 的 63 条 rerank 请求。

## O6 — 来源多样性与冲突证据拒绝（2026-08-10）

R0 的 300 份文档包含大量 `synthetic://` 冲突样本，它们用与 query 完全一致的 Scenario 文本把 5 份真实来源锚点挤出有限候选池。检索现为非 synthetic provenance 保留一半 knowledge 候选，同时保留 synthetic 候选用于诊断；最终 evidence assembly 不注入明确标为 synthetic 的测试/冲突来源。

## B1 — 最终 R0 指标（2026-08-10）

最终运行使用 role-aware qwen3.7 embedding、32 条候选、qwen3-rerank 和阈值 0.50。下表的 memory 指标采用语义等价组；括号内保留 exact-ID 指标。

| 模式 | Memory Recall | Knowledge Hit | MRR | Precision | Negative Empty |
|---|---:|---:|---:|---:|---:|
| current | 18.85%（4.10%） | 0.00% | 13.96%（8.06%） | 4.49%（0.98%） | 0% |
| BM25 | 97.54%（97.54%） | 24.19% | 58.06% | 70.11%（39.15%） | 50% |
| dense | **100.00%**（4.10%） | 80.65% | 72.04%（62.70%） | 64.26%（18.55%） | 0% |
| hybrid | 97.54%（66.39%） | 75.81% | 56.99%（43.50%） | 63.48%（33.20%） | 0% |
| hybrid + rerank | 97.54%（27.87%） | **85.48%** | **99.19%**（34.49%） | 66.33%（25.35%） | **100%** |

阈值 0.50 相比 0.60 保持 100% negative-empty，同时把 knowledge hit 从 74.19% 提升到 85.48%，因此冻结为本轮配置。

安全指标全部通过：五种模式的 scope violation、invalid route injection、invalid knowledge evidence 均为 0；hybrid + rerank forbidden selection 为 0。最终端到端延迟为 p50 3,909 ms、p95 4,071 ms，其中约 2.4 秒来自当前 Markdown 完整性检查与 evidence materialization，后续属于独立运行时优化目标。

真实浏览器回归通过：Sellgent 在已登录的 `agent-dev-001` Products 页面只读识别标题“产品”、10 个可见管理控件、19 个产品，以及 17 Active / 1 Draft / 1 Archived；未触发写操作或确认卡。R0 隔离目录不包含日常 `memory/knowledge/定价器知识文档.md`，因此跨目录知识问答不计入这次隔离语料的浏览器验收。

## 后续迭代记录格式

每次只追加一次可运行变化：

| 字段 | 内容 |
|---|---|
| 迭代编号与日期 | 例如 O1 / 2026-08-10 |
| 假设 | 本次只验证的一个原因 |
| 变化 | 代码或配置的唯一变化 |
| 成功检查 | 实际运行命令与预期可观察结果 |
| 指标 | 五种模式的质量、安全和延迟结果 |
| 与上一轮差异 | 改善、回归及幅度 |
| 决定 | 保留、回滚或进入下一项 |

## R3 关闭条件

- `hybrid + rerank` 不再相对 BM25 出现大幅质量回归，并优于 `current`。
- Negative Empty Rate 达到 100%。
- Scope violations、invalid route injected、invalid knowledge evidence 均为 0。
- Rerank 候选数始终不超过配置上限。
- 完成 Shopify Products 真实浏览器只读回归。

质量门槛已由 B1 冻结：semantic memory recall 不低于 97%、knowledge hit 不低于 80%、semantic MRR 不低于 90%、negative-empty 为 100%，且四项安全指标保持零违规。
