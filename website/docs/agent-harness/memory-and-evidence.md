---
title: "记忆与证据"
sidebar_position: 6
sources:
  - src/harness/memory/retrieval/controller.ts
  - src/harness/memory/retrieval/evidencePack.ts
  - src/harness/memory/storage/sqliteMemorySearchIndex.ts
---

# 记忆与证据

记忆应降低重新发现操作方法的成本，不能成为越过实时事实和用户授权的捷径。

## 三种不同的判断

1. **找得到**：索引是否返回相关候选？
2. **用得上**：候选是否适合当前任务、站点和账户？
3. **信得过**：有无来源和足够证据，是否与当前观察冲突？

相似度主要帮助第一步，不能自动解决后两步。检索排名不是授权等级，也不是事实置信度的通用刻度。

## Sellgent 的当前实现

检索控制器采用有界的规划、检索与证据评估流程。页面 origin 不可用时不会按可靠证据注入候选；证据不足时，最多再发起一轮实质不同的查询。

来源数据与派生索引分开保存。Embedding 与 Rerank 默认是可选增强，不应成为理解基本记忆流程的先决条件。

## 学习与排障

当 Agent 忽略一条经验，依次检查作用域、召回、评估和上下文预算，而不是马上提高向量相似度阈值。

当 Agent 使用了错误经验，要检查来源是否陈旧、账户是否匹配以及冲突如何处理。真正写入时仍要经过当前页面的 Gate。

## 源码入口

- [src/harness/memory/retrieval/controller.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/memory/retrieval/controller.ts)
- [src/harness/memory/retrieval/evidencePack.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/memory/retrieval/evidencePack.ts)
- [src/harness/memory/storage/sqliteMemorySearchIndex.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/memory/storage/sqliteMemorySearchIndex.ts)
