# Durable storage module boundaries

- `session/sessionStore.ts` owns only the conversation-history persistence port and session metadata.
- `session/jsonlSessionStore.ts` owns only the JSONL implementation of that port.
- `durable/run.ts` owns the Durable Run aggregate, checkpoint inputs, persistence port, and deterministic run helpers.
- `durable/sqliteRunStore.ts` owns only the SQLite implementation of the Durable Run port.
- Persisted field names, JSON shapes, SQLite schema, checkpoint order, and runtime text remain unchanged.
- Callers import domain types from their owning module; compatibility barrels are intentionally not retained.
