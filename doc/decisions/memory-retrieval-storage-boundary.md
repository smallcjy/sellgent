# Memory retrieval and storage boundary

- `MemoryService` remains the only Memory facade consumed by the harness.
- `RetrievalController` owns planner → retrieve → RRF → rerank → judge policy.
- `MemorySearchIndex` returns scoped sparse and dense candidates, never fused rankings.
- `retrieval/ranking.ts` is the single owner of RRF and typed selection policy.
- Retrieval attribution owns its bounded trace state independently of controller flow.
- Retrieval prompts remain byte-for-byte stable and live outside protocol parsing.
- `MemoryStore` owns canonical memory CRUD and legacy JSONL import semantics.
- `KnowledgeStore` owns knowledge metadata, chunks, embeddings, and derived indexes.
- `SqliteMemorySearchIndex` owns rebuildable sparse/dense indexes and diagnostics.
- Concrete SQLite stores may share one database file but manage separate schema areas.
- Template file formats, SQLite schema, vector encoding, ranking parameters, and public behavior do not change.
