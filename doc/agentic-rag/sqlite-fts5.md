# SQLite FTS5 Index

SQLite FTS5 是 sqlite 内置的全文检索模块，适合搜索文章、笔记、邮件等长文本。sqlite 是基于倒排索引的虚拟表。

## FTS5 的核心原理
FTS5 使用倒排索引（Inverted Index）来实现高效的全文检索。它将文档中的每个词（token）映射到包含该词的文档列表中，从而能够在大量文本中快速定位包含特定关键词的文档。

现在有三篇文档 A、B、C。

| rowid | 内容                                      |
| ----: | --------------------------------------- |
|     A | SQLite supports full text search        |
|     B | SQLite is an embedded database          |
|     C | Elasticsearch provides full text search |


FTS5 会先对文档进行分词

```
文档 1 → sqlite, supports, full, text, search
文档 2 → sqlite, is, an, embedded, database
文档 3 → elasticsearch, provides, full, text, search
```

然后建立倒排索引：

```
sqlite → [A, B]
supports → [A]
full → [A, C]
text → [A, C]
search → [A, C]
is → [B]
an → [B]
embedded → [B]
database → [B]
elasticsearch → [C]
provides → [C]
```

使用 MATCH 查询时，FTS5 会根据查询词在倒排索引中查找对应的文档列表，并返回匹配的文档。

MATCH 'sqlite' -> 返回文档 A 和 B，因为它们都包含 'sqlite'。