---
title: "Memory：来源、索引与证据"
sidebar_position: 7
sources:
  - src/harness/memory/memoryService.ts
  - src/harness/memory/retrieval/controller.ts
  - src/harness/memory/retrieval/evidencePack.ts
  - src/harness/memory/storage/sqliteMemoryStore.ts
  - src/harness/memory/storage/sqliteMemorySearchIndex.ts
---

# Memory：来源、索引与证据

**职责：**管理可复用经验与知识，并在当前任务需要时返回受作用域约束的证据。

## 来源与索引分离

Memory Store 保存来源数据；Search Index 服务检索。索引和向量可以重建，不能因为它们便于查询就把它们当成唯一事实来源。

Embedding 与 Rerank 是可选外部服务，各自使用独立配置。它们接收检索文本，启用前需要理解数据会发送到哪里。

## 检索不是直接注入

RetrievalController 先规划查询，再检索候选、评估证据是否足够；不足时只允许有界的进一步检索。当前控制器最多规划三个 intent，并在必要时追加一次实质不同的查询。

没有可靠的页面 origin 时，不把候选内容注入为可靠证据；评估不可用时采取保守处理。账户和页面作用域约束是检索正确性的一部分，不是排序优化。

## 记忆不授予权限

用户模板、站点经验和知识文本可以帮助选择动作，却不能批准写入。旧经验也不能替代当前页面读回。

排障时分别看来源是否正确、作用域是否匹配、候选是否找回、评估是否选中，以及上下文是否最终容纳证据，不能只调整相似度阈值。

## 源码入口

- [src/harness/memory/memoryService.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/memory/memoryService.ts)
- [src/harness/memory/retrieval/controller.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/memory/retrieval/controller.ts)
- [src/harness/memory/retrieval/evidencePack.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/memory/retrieval/evidencePack.ts)
- [src/harness/memory/storage/sqliteMemoryStore.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/memory/storage/sqliteMemoryStore.ts)
- [src/harness/memory/storage/sqliteMemorySearchIndex.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/memory/storage/sqliteMemorySearchIndex.ts)
