import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { MemoryEntry, MemoryStore, NewMemoryEntry, RouteDetail } from './memoryStore.js';

/** How many memories may be injected at once. */
const DEFAULT_RECALL_LIMIT = 8;

const SPARSE_RETRIEVAL_COMPONENT = 'sparse-retrieval';
const SPARSE_RETRIEVAL_VERSION = 'sparse-bm25-v2';
const SPARSE_RETRIEVAL_CONFIG_HASH = createHash('sha256')
  .update('unicode61+cjk-bigram+identifier-normalization-v1+dense-source-text-v1')
  .digest('hex');
const DENSE_RETRIEVAL_COMPONENT = 'dense-retrieval';
const DENSE_RETRIEVAL_VERSION = 'dense-exact-cosine-rrf-v1';
const DENSE_INDEX_BATCH_SIZE = 20;
const RRF_K = 60;

export type SparseRetrievalKind = MemoryEntry['kind'] | 'knowledge';

/** A page scope resolved by code before retrieval starts. */
export type SparseRetrievalScope =
  | { origin: string; account: { status: 'identified'; id: string } }
  | { origin: string; account: { status: 'unavailable' } };

export interface SparseRetrievalRequest {
  query: string;
  scope: SparseRetrievalScope;
  kinds: readonly SparseRetrievalKind[];
  limit: number;
}

/** Retrieval metadata only. Knowledge bodies remain behind TemplateStore's evidence boundary. */
export interface SparseCandidate {
  unitId: string;
  parentId: string;
  kind: SparseRetrievalKind;
  lexicalRank: number;
  lexicalScore: number;
  contentHash: string;
  indexHash: string;
  name?: string;
  source?: string;
  lastChanged?: string;
  headingPath?: string[];
  memory?: MemoryEntry;
  /** Stable knowledge chunk ID for late evidence materialization only. */
  knowledgeChunkId?: string;
  /** Internal contextual text for embedding/rerank only; never evidence to inject. */
  retrievalText: string;
}

/** Compatibility contract for one dense vector space. Never contains credentials. */
export interface DenseEmbeddingContract {
  provider: string;
  model: string;
  version: string;
  dimensions: number;
  inputSemantics: 'symmetric-v1' | 'query-document-v1';
  normalization: 'l2';
  encoding: 'float32-le-v1';
}

/** Embeddings are supplied by an adapter; the store owns no network transport. */
export interface DenseEmbeddingProvider {
  readonly contract: DenseEmbeddingContract;
  embedDocuments(texts: readonly string[], signal?: AbortSignal): Promise<readonly Float32Array[]>;
  embedQuery(text: string, signal?: AbortSignal): Promise<Float32Array>;
}

export interface DenseQuery {
  contract: DenseEmbeddingContract;
  vector: Float32Array;
}

export interface DenseIndexResult {
  status: 'ready' | 'error';
  modelId: string;
  sources: number;
  embedded: number;
  reused: number;
}

/** RRF keeps raw lexical and semantic ranks for diagnostics without mixing score scales. */
export interface HybridCandidate extends Omit<SparseCandidate, 'lexicalRank' | 'lexicalScore'> {
  lexicalRank?: number;
  lexicalScore?: number;
  denseRank?: number;
  denseScore?: number;
  fusedRank: number;
  rrfScore: number;
}

export interface DenseCandidate extends Omit<SparseCandidate, 'lexicalRank' | 'lexicalScore'> {
  denseRank: number;
  denseScore: number;
}

export type RerankDiagnosticStatus = 'selected' | 'empty' | 'reranker_unavailable';
export type RerankDiagnosticReason =
  | 'selected'
  | 'below_relevance_threshold'
  | 'selection_limit'
  | 'reranker_unavailable';

export interface RerankCandidateDiagnostic {
  unitId: string;
  kind: SparseRetrievalKind;
  lexicalRank?: number;
  lexicalScore?: number;
  denseRank?: number;
  denseScore?: number;
  fusedRank?: number;
  rrfScore?: number;
  rerankRank?: number;
  rerankScore?: number;
  decision: 'selected' | 'rejected';
  reason: RerankDiagnosticReason;
}

export interface RerankDiagnostic {
  queryHash: string;
  provider: string;
  model: string;
  version: string;
  policyHash: string;
  status: RerankDiagnosticStatus;
  lexicalCount: number;
  denseCount: number;
  fusedCount: number;
  candidateCount: number;
  rerankedCount: number;
  selectedCount: number;
  retrievalDurationMs: number;
  rerankDurationMs: number;
  durationMs: number;
  cacheHit: boolean;
  candidates: readonly RerankCandidateDiagnostic[];
}

type SparseScopeKind = 'global' | 'origin' | 'account';

interface SparseSourceUnit {
  unitId: string;
  parentId: string;
  kind: SparseRetrievalKind;
  scopeKind: SparseScopeKind;
  origin?: string;
  account?: string;
  name?: string;
  source?: string;
  lastChanged?: string;
  headingPath?: string[];
  title: string;
  context: string;
  body: string;
  /** Original contextual text for embedding; never FTS-expanded tokens or scope metadata. */
  denseText: string;
  contentHash: string;
  indexHash: string;
  memoryId?: string;
  knowledgeChunkId?: string;
}

/**
 * Local JSONL implementation of the memory store (one file, one entry per line).
 *
 * Same conventions as `JsonlSessionStore`: append-only for writes, per-line
 * fault tolerance on read (a corrupt line is skipped, never fatal), and the
 * file itself is the only source of truth — no sidecar index to drift out of
 * sync with it.
 *
 * Deletion is the one operation that rewrites the file. It has to: the user
 * asked for the memory to be gone, and an append-only tombstone would leave the
 * text on disk. `forget()` therefore rewrites without the deleted line.
 *
 * Single-process assumption, as elsewhere: no file locking.
 */
export class JsonlMemoryStore implements MemoryStore {
  constructor(private readonly filePath: string) {}

  async remember(entry: NewMemoryEntry): Promise<void> {
    const existing = await this.all();

    // Fold near-duplicates instead of appending. Repeating a correction is the
    // signal that it matters, not a reason to store it twice — and a corpus
    // padded with restatements crowds out everything else at recall time.
    // Routes fold on their goal, not their text: two routes can describe the
    // same steps while leading somewhere different, and folding those together
    // would leave one goal pointing at the other's landmarks.
    const duplicate = existing.find((e) =>
      e.kind === entry.kind &&
      e.origin === entry.origin &&
      e.account === entry.account &&
      (entry.kind === 'route'
        ? normalize(e.route?.goal ?? '') === normalize(entry.route?.goal ?? '')
        : normalize(e.text) === normalize(entry.text)),
    );

    // A re-taught route replaces its predecessor rather than bumping a counter.
    // The new landmarks were captured on the page as it is now, and keeping the
    // older ones would be keeping the staler evidence of the two.
    if (duplicate && entry.kind === 'route') {
      duplicate.text = entry.text;
      duplicate.route = entry.route;
      duplicate.timesSeen++;
      duplicate.learnedAt = new Date().toISOString();
      await this.rewrite(existing);
      return;
    }

    if (duplicate) {
      duplicate.timesSeen++;
      duplicate.learnedAt = new Date().toISOString();
      await this.rewrite(existing);
      return;
    }

    // A strategy that shows up under a second account on the same origin is not
    // account-specific after all — it is how this user works the site. Promote
    // it rather than keeping two copies that recall would both return.
    // Routes never promote: promotion means "this does not depend on the
    // account", which is exactly what a route cannot claim.
    const sibling = existing.find(
      (e) =>
        entry.kind === 'working_strategy' &&
        e.kind === 'working_strategy' &&
        e.origin === entry.origin &&
        e.account !== entry.account &&
        normalize(e.text) === normalize(entry.text),
    );

    if (sibling && entry.kind === 'working_strategy') {
      sibling.kind = 'site_knowledge';
      delete sibling.account;
      sibling.timesSeen++;
      sibling.learnedAt = new Date().toISOString();
      await this.rewrite(existing);
      return;
    }

    const record: MemoryEntry = {
      id: randomUUID(),
      ...entry,
      learnedAt: new Date().toISOString(),
      timesSeen: 1,
      successCount: 0,
      failureCount: 0,
    };
    await mkdir(dirname(this.filePath), { recursive: true });
    await appendFile(this.filePath, `${JSON.stringify(record)}\n`, 'utf8');
  }

  async recall(
    origin: string,
    account: string | undefined,
    limit = DEFAULT_RECALL_LIMIT,
  ): Promise<MemoryEntry[]> {
    const all = await this.all();
    return all
      .filter((e) => {
        if (e.origin !== origin) return false;
        // Routes are retrieved by goal and gated on landmarks, not recalled by
        // page. Letting one through here would inject a route hint with no
        // expiry check behind it.
        if (e.kind === 'route') return false;
        // Site knowledge holds for every account on the origin. A strategy
        // holds only for the account that taught it — applying one account's
        // strategy to another is the leak this split exists to prevent.
        if (e.kind === 'site_knowledge') return true;
        return account !== undefined && e.account === account;
      })
      .filter((e) => shouldRecall(e))
      .slice(0, limit);
  }

  async routes(origin: string, account: string | undefined): Promise<MemoryEntry[]> {
    const all = await this.all();
    return all
      .filter(
        (e) =>
          e.kind === 'route' &&
          e.origin === origin &&
          e.route !== undefined &&
          // Scoped like a strategy: a route often depends on what this account is
          // allowed to see, so it does not cross accounts.
          account !== undefined &&
          e.account === account,
      )
      .filter((e) => shouldRecall(e));
  }

  /** Newest first. Corrupt lines are skipped; a bad line never hides the rest. */
  async all(): Promise<MemoryEntry[]> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch {
      return [];
    }

    const entries: MemoryEntry[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as MemoryEntry;
        if (isValid(parsed)) entries.push(parsed);
      } catch {
        // Half-written tail line or hand-edited garbage. Skip it.
      }
    }

    return entries.sort((a, b) => b.learnedAt.localeCompare(a.learnedAt));
  }

  async forget(id: string): Promise<boolean> {
    const all = await this.all();
    const remaining = all.filter((e) => e.id !== id);
    if (remaining.length === all.length) return false;
    await this.rewrite(remaining);
    return true;
  }

  async markOutcome(id: string, success: boolean): Promise<void> {
    const all = await this.all();
    const entry = all.find((e) => e.id === id);
    if (!entry) return;

    if (success) {
      entry.successCount = (entry.successCount ?? 0) + 1;
    } else {
      entry.failureCount = (entry.failureCount ?? 0) + 1;
    }

    await this.rewrite(all);
  }

  /** Replace the file wholesale. Used by deletion and by in-place updates. */
  private async rewrite(entries: MemoryEntry[]): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const body = entries.map((e) => JSON.stringify(e)).join('\n');
    await writeFile(this.filePath, body ? `${body}\n` : '', 'utf8');
  }
}

/** Result of importing the legacy JSONL source into the SQLite memory store. */
export interface JsonlMigrationResult {
  sourcePresent: boolean;
  imported: number;
  existing: number;
  skipped: boolean;
}

interface MemoryLineage {
  kind: 'runtime' | 'jsonl' | 'legacy';
  source: string;
  contentHash?: string;
  importedAt?: string;
}

const RUNTIME_MEMORY_LINEAGE: MemoryLineage = {
  kind: 'runtime',
  source: 'runtime://memory-store',
};

/**
 * Local SQLite implementation of the memory store.
 *
 * JSONL remains readable for migration, but this store is the runtime source
 * of truth. The public MemoryStore boundary stays unchanged: Kernel and CLI
 * continue to ask for memories, never for SQL rows or database files.
 *
 * The database deliberately contains only canonical memory records in R1-A.
 * Knowledge metadata and retrieval chunks arrive in the next R1 change, so a
 * partial migration cannot accidentally make a document look searchable.
 */
export class SqliteMemoryStore implements MemoryStore {
  private readonly db: DatabaseSync;

  constructor(filePath: string) {
    mkdirSync(dirname(filePath), { recursive: true });
    this.db = new DatabaseSync(filePath);
    this.db.exec(`
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS memory_entries (
        sequence INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL CHECK (kind IN ('site_knowledge', 'working_strategy', 'route')),
        origin TEXT NOT NULL,
        account TEXT,
        text TEXT NOT NULL CHECK (trim(text) <> ''),
        trigger TEXT,
        content_hash TEXT NOT NULL,
        provenance_kind TEXT NOT NULL CHECK (provenance_kind IN ('runtime', 'jsonl', 'legacy')),
        provenance_source TEXT NOT NULL,
        provenance_content_hash TEXT,
        provenance_imported_at TEXT,
        index_status TEXT NOT NULL CHECK (index_status IN ('ready', 'error')),
        index_error TEXT,
        learned_at TEXT NOT NULL,
        times_seen INTEGER NOT NULL CHECK (times_seen >= 1),
        success_count INTEGER NOT NULL CHECK (success_count >= 0),
        failure_count INTEGER NOT NULL CHECK (failure_count >= 0),
        route_goal TEXT,
        route_path TEXT,
        route_landmarks TEXT,
        route_captured_at TEXT,
        CHECK (kind <> 'site_knowledge' OR account IS NULL),
        CHECK (
          kind <> 'route' OR (
            route_goal IS NOT NULL AND trim(route_goal) <> '' AND
            route_path IS NOT NULL AND trim(route_path) <> '' AND
            route_landmarks IS NOT NULL AND
            route_captured_at IS NOT NULL AND trim(route_captured_at) <> ''
          )
        )
      );

      CREATE INDEX IF NOT EXISTS memory_entries_scope_order
        ON memory_entries(origin, kind, account, learned_at DESC, sequence ASC);

      CREATE TABLE IF NOT EXISTS memory_imports (
        source_path TEXT PRIMARY KEY,
        content_hash TEXT NOT NULL,
        imported_at TEXT NOT NULL
      );
    `);
    this.ensureColumn('memory_entries', 'content_hash', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('memory_entries', 'provenance_kind', "TEXT NOT NULL DEFAULT 'legacy'");
    this.ensureColumn('memory_entries', 'provenance_source', "TEXT NOT NULL DEFAULT 'legacy://sqlite'");
    this.ensureColumn('memory_entries', 'provenance_content_hash', 'TEXT');
    this.ensureColumn('memory_entries', 'provenance_imported_at', 'TEXT');
    this.ensureColumn('memory_entries', 'index_status', "TEXT NOT NULL DEFAULT 'ready'");
    this.ensureColumn('memory_entries', 'index_error', 'TEXT');
    this.backfillMemoryMetadata();
  }

  async remember(entry: NewMemoryEntry): Promise<void> {
    this.transaction(() => {
      const existing = this.readAll();
      const duplicate = existing.find((candidate) =>
        candidate.kind === entry.kind &&
        candidate.origin === entry.origin &&
        candidate.account === entry.account &&
        (entry.kind === 'route'
          ? normalize(candidate.route?.goal ?? '') === normalize(entry.route?.goal ?? '')
          : normalize(candidate.text) === normalize(entry.text)),
      );

      const now = new Date().toISOString();
      if (duplicate && entry.kind === 'route') {
        this.db
          .prepare(
            `UPDATE memory_entries
             SET text = ?, route_goal = ?, route_path = ?, route_landmarks = ?,
                 route_captured_at = ?, times_seen = ?, learned_at = ?
             WHERE id = ?`,
          )
          .run(
            entry.text,
            entry.route?.goal ?? '',
            entry.route?.path ?? '',
            JSON.stringify(entry.route?.landmarks ?? []),
            entry.route?.capturedAt ?? '',
            duplicate.timesSeen + 1,
            now,
            duplicate.id,
          );
        this.refreshMemoryMetadata(duplicate.id);
        return;
      }

      if (duplicate) {
        this.db
          .prepare('UPDATE memory_entries SET times_seen = ?, learned_at = ? WHERE id = ?')
          .run(duplicate.timesSeen + 1, now, duplicate.id);
        return;
      }

      const sibling = existing.find(
        (candidate) =>
          entry.kind === 'working_strategy' &&
          candidate.kind === 'working_strategy' &&
          candidate.origin === entry.origin &&
          candidate.account !== entry.account &&
          normalize(candidate.text) === normalize(entry.text),
      );

      if (sibling && entry.kind === 'working_strategy') {
        this.db
          .prepare(
            `UPDATE memory_entries
             SET kind = 'site_knowledge', account = NULL, times_seen = ?, learned_at = ?
             WHERE id = ?`,
          )
          .run(sibling.timesSeen + 1, now, sibling.id);
        this.refreshMemoryMetadata(sibling.id);
        return;
      }

      this.insert({
        id: randomUUID(),
        ...entry,
        learnedAt: now,
        timesSeen: 1,
        successCount: 0,
        failureCount: 0,
      });
    });
  }

  async recall(
    origin: string,
    account: string | undefined,
    limit = DEFAULT_RECALL_LIMIT,
  ): Promise<MemoryEntry[]> {
    return this.read(
      `SELECT * FROM memory_entries
       WHERE origin = ?
         AND index_status = 'ready'
         AND kind <> 'route'
         AND (kind = 'site_knowledge' OR (? IS NOT NULL AND account = ?))
         AND (
           success_count + failure_count < 3 OR
           failure_count * 2 < success_count + failure_count
         )
       ORDER BY learned_at DESC, sequence ASC
       LIMIT ?`,
      origin,
      account ?? null,
      account ?? null,
      limit,
    );
  }

  async routes(origin: string, account: string | undefined): Promise<MemoryEntry[]> {
    if (!account) return [];
    return this.read(
      `SELECT * FROM memory_entries
       WHERE origin = ?
         AND index_status = 'ready'
         AND kind = 'route'
         AND account = ?
         AND (
           success_count + failure_count < 3 OR
           failure_count * 2 < success_count + failure_count
         )
       ORDER BY learned_at DESC, sequence ASC`,
      origin,
      account,
    );
  }

  /**
   * Search the local, rebuildable sparse index. This is intentionally outside
   * MemoryStore: canonical memory writes remain a narrow boundary, while
   * BM25/FTS are replaceable derived data.
   */
  async searchSparse(request: SparseRetrievalRequest): Promise<SparseCandidate[]> {
    const match = sparseMatchQuery(request.query);
    const kinds = [...new Set(request.kinds)];
    if (!match || kinds.length === 0 || request.limit <= 0) return [];

    const sources = this.sparseSources();
    this.ensureSparseIndex(sources);

    const kindPlaceholders = kinds.map(() => '?').join(', ');
    const scope = request.scope.account.status === 'identified'
      ? {
          sql:
            `(u.scope_kind = 'global' OR ` +
            `(u.scope_kind = 'origin' AND u.origin = ?) OR ` +
            `(u.scope_kind = 'account' AND u.origin = ? AND u.account = ?))`,
          params: [request.scope.origin, request.scope.origin, request.scope.account.id],
        }
      : {
          sql: `(u.scope_kind = 'global' OR (u.scope_kind = 'origin' AND u.origin = ?))`,
          params: [request.scope.origin],
        };

    const rankedRows = this.db
      .prepare(
        `SELECT u.*, bm25(sparse_retrieval_fts, 8.0, 3.0, 1.0) AS lexical_score
         FROM sparse_retrieval_fts
         JOIN sparse_retrieval_units u ON u.unit_rowid = sparse_retrieval_fts.rowid
         LEFT JOIN memory_entries m ON m.id = u.memory_id
         WHERE sparse_retrieval_fts MATCH ?
           AND u.kind IN (${kindPlaceholders})
           AND ${scope.sql}
           AND (
             u.memory_id IS NULL OR (
               m.id IS NOT NULL AND m.index_status = 'ready' AND (
                 m.success_count + m.failure_count < 3 OR
                 m.failure_count * 2 < m.success_count + m.failure_count
               )
             )
           )
         ORDER BY lexical_score ASC, u.unit_id ASC
         LIMIT ?`,
      )
      .all(
        match,
        ...kinds,
        ...scope.params,
        kinds.length === 1 && kinds[0] === 'knowledge' ? request.limit * 4 : request.limit,
      );
    const rows = kinds.length === 1 && kinds[0] === 'knowledge'
      ? reserveNonSyntheticKnowledge(rankedRows, request.limit, (row) => nullableStringField(row, 'source'))
      : rankedRows.slice(0, request.limit);

    const memoryIds = rows
      .map((row) => nullableStringField(row, 'memory_id'))
      .filter((id): id is string => id !== undefined);
    const memories = this.memoriesById(memoryIds);

    return rows.map((row, index) => {
      const memoryId = nullableStringField(row, 'memory_id');
      const headingPath = nullableStringField(row, 'heading_path');
      return {
        unitId: stringField(row, 'unit_id'),
        parentId: stringField(row, 'parent_id'),
        kind: stringField(row, 'kind') as SparseRetrievalKind,
        lexicalRank: index + 1,
        lexicalScore: numberField(row, 'lexical_score'),
        contentHash: stringField(row, 'content_hash'),
        indexHash: stringField(row, 'index_hash'),
        ...(nullableStringField(row, 'display_name')
          ? { name: nullableStringField(row, 'display_name') }
          : {}),
        ...(nullableStringField(row, 'source') ? { source: nullableStringField(row, 'source') } : {}),
        ...(nullableStringField(row, 'last_changed')
          ? { lastChanged: nullableStringField(row, 'last_changed') }
          : {}),
        ...(headingPath ? { headingPath: sparseHeadingPath(headingPath) } : {}),
        ...(memoryId && memories.get(memoryId) ? { memory: memories.get(memoryId)! } : {}),
        ...(nullableStringField(row, 'knowledge_chunk_id')
          ? { knowledgeChunkId: nullableStringField(row, 'knowledge_chunk_id') }
          : {}),
        retrievalText: stringField(row, 'dense_text'),
      };
    });
  }

  /**
   * Build or resume the local dense index from canonical retrieval units.
   *
   * The provider call is deliberately injected: this store owns durable state,
   * vector validation, and scope-safe retrieval, but never credentials or HTTP.
   * A failed batch leaves valid prior batches reusable and returns an error state
   * instead of exposing a partial dense index to a browser task.
   */
  async synchronizeDenseIndex(
    provider: DenseEmbeddingProvider,
    signal?: AbortSignal,
  ): Promise<DenseIndexResult> {
    const contract = provider.contract;
    assertDenseContract(contract);
    const sources = this.sparseSources();
    this.ensureSparseIndex(sources);
    this.ensureDenseSchema();

    const modelId = this.activateDenseModel(contract);
    const sourceDigest = denseSourceDigest(sources);
    const existing = new Map(
      this.db
        .prepare(
          `SELECT unit_id, index_hash, vector, status
           FROM retrieval_embeddings WHERE model_id = ?`,
        )
        .all(modelId)
        .map((row) => [stringField(row, 'unit_id'), row] as const),
    );
    const pending = sources.filter((source) => {
      const row = existing.get(source.unitId);
      return !row ||
        stringField(row, 'index_hash') !== source.indexHash ||
        stringField(row, 'status') !== 'ready' ||
        !isL2Normalized(decodeDenseVector(row.vector, contract.dimensions));
    });
    const reused = sources.length - pending.length;
    let embedded = 0;

    try {
      for (let start = 0; start < pending.length; start += DENSE_INDEX_BATCH_SIZE) {
        if (signal?.aborted) throw new Error('Embedding indexing aborted.');
        const batch = pending.slice(start, start + DENSE_INDEX_BATCH_SIZE);
        const vectors = await provider.embedDocuments(batch.map((source) => source.denseText), signal);
        if (vectors.length !== batch.length) throw new Error('Embedding response count did not match its request.');
        this.transaction(() => {
          const upsert = this.db.prepare(
            `INSERT INTO retrieval_embeddings(unit_id, model_id, index_hash, vector, status, index_error, embedded_at)
             VALUES (?, ?, ?, ?, 'ready', NULL, ?)
             ON CONFLICT(unit_id, model_id) DO UPDATE SET
               index_hash = excluded.index_hash,
               vector = excluded.vector,
               status = 'ready',
               index_error = NULL,
               embedded_at = excluded.embedded_at`,
          );
          batch.forEach((source, index) => {
            const vector = normalizeDenseVector(vectors[index]!, contract.dimensions);
            upsert.run(source.unitId, modelId, source.indexHash, encodeDenseVector(vector), new Date().toISOString());
          });
        });
        embedded += batch.length;
      }
    } catch {
      this.transaction(() => {
        this.writeDenseIndexState(contract, sourceDigest, 'error', 'Embedding provider request failed.');
      });
      return { status: 'error', modelId, sources: sources.length, embedded, reused };
    }

    this.transaction(() => {
      // A vector may only survive when its source unit and source hash still
      // exist. This makes deletes and content changes restart-safe without an
      // FK to the intentionally rebuildable sparse unit table.
      this.db.prepare(
        `DELETE FROM retrieval_embeddings
         WHERE model_id = ? AND NOT EXISTS (
           SELECT 1 FROM sparse_retrieval_units u
           WHERE u.unit_id = retrieval_embeddings.unit_id
             AND u.index_hash = retrieval_embeddings.index_hash
         )`,
      ).run(modelId);
      this.writeDenseIndexState(contract, sourceDigest, 'ready', null);
    });
    return { status: 'ready', modelId, sources: sources.length, embedded, reused };
  }

  /**
   * Fuse scoped BM25 and scoped exact-cosine candidates with reciprocal-rank
   * fusion. If dense vectors are absent, incomplete, invalid, or mismatched,
   * this returns lexical candidates only — no recency fallback and no leak.
   */
  async searchHybrid(
    request: SparseRetrievalRequest,
    dense?: DenseQuery,
  ): Promise<HybridCandidate[]> {
    const lexical = await this.searchSparse(request);
    if (!dense) return fuseCandidates(lexical, []).slice(0, request.limit);

    let denseCandidates: DenseCandidate[] = [];
    try {
      denseCandidates = this.searchDenseCandidates(request, dense);
    } catch {
      // The lexical result is already safe and useful. A malformed optional
      // vector must not turn a read-only browser task into an error.
    }
    // Each channel independently obeys request.limit, but their union can be
    // almost twice as large. The caller's limit is a final candidate contract,
    // not a per-channel hint, so enforce it after RRF has established rank.
    return fuseCandidates(lexical, denseCandidates).slice(0, request.limit);
  }

  /** Scoped exact-cosine retrieval for evaluation and type-policy composition. */
  async searchDense(request: SparseRetrievalRequest, dense: DenseQuery): Promise<DenseCandidate[]> {
    try {
      return this.searchDenseCandidates(request, dense);
    } catch {
      return [];
    }
  }

  /**
   * Store bounded, content-free retrieval diagnostics. Candidate text and the
   * raw user request deliberately never cross this persistence boundary.
   */
  recordRerankDiagnostic(diagnostic: RerankDiagnostic): void {
    this.ensureRerankDiagnosticSchema();
    this.transaction(() => {
      const createdAt = new Date().toISOString();
      const inserted = this.db.prepare(
        `INSERT INTO retrieval_diagnostic_runs(
          query_hash, reranker_provider, reranker_model, reranker_version,
          policy_hash, status, lexical_count, dense_count, fused_count,
          candidate_count, reranked_count, selected_count, retrieval_duration_ms,
          rerank_duration_ms, duration_ms, cache_hit, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        diagnostic.queryHash,
        diagnostic.provider,
        diagnostic.model,
        diagnostic.version,
        diagnostic.policyHash,
        diagnostic.status,
        diagnostic.lexicalCount,
        diagnostic.denseCount,
        diagnostic.fusedCount,
        diagnostic.candidateCount,
        diagnostic.rerankedCount,
        diagnostic.selectedCount,
        diagnostic.retrievalDurationMs,
        diagnostic.rerankDurationMs,
        diagnostic.durationMs,
        diagnostic.cacheHit ? 1 : 0,
        createdAt,
      );
      const runId = Number(inserted.lastInsertRowid);
      const insertCandidate = this.db.prepare(
        `INSERT INTO retrieval_candidate_diagnostics(
          run_id, unit_id, kind, lexical_rank, lexical_score, dense_rank,
          dense_score, fused_rank, rrf_score, rerank_rank, rerank_score,
          decision, reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const candidate of diagnostic.candidates) {
        insertCandidate.run(
          runId,
          candidate.unitId,
          candidate.kind,
          candidate.lexicalRank ?? null,
          candidate.lexicalScore ?? null,
          candidate.denseRank ?? null,
          candidate.denseScore ?? null,
          candidate.fusedRank ?? null,
          candidate.rrfScore ?? null,
          candidate.rerankRank ?? null,
          candidate.rerankScore ?? null,
          candidate.decision,
          candidate.reason,
        );
      }
      this.db.prepare(
        `DELETE FROM retrieval_diagnostic_runs
         WHERE id NOT IN (
           SELECT id FROM retrieval_diagnostic_runs ORDER BY id DESC LIMIT 500
         )`,
      ).run();
    });
  }

  async all(): Promise<MemoryEntry[]> {
    return this.readAll();
  }

  async forget(id: string): Promise<boolean> {
    return this.transaction(() => {
      const result = this.db.prepare('DELETE FROM memory_entries WHERE id = ?').run(id);
      return Number(result.changes) > 0;
    });
  }

  async markOutcome(id: string, success: boolean): Promise<void> {
    this.transaction(() => {
      this.db
        .prepare(
          success
            ? 'UPDATE memory_entries SET success_count = success_count + 1 WHERE id = ?'
            : 'UPDATE memory_entries SET failure_count = failure_count + 1 WHERE id = ?',
        )
        .run(id);
    });
  }

  /**
   * Import a JSONL snapshot once per content hash. Existing UUIDs are never
   * overwritten: after cutover SQLite may contain new runtime memories that
   * are intentionally absent from the old JSONL file.
   */
  importLegacyJsonl(
    sourcePath: string,
    contentHash: string,
    entries: readonly MemoryEntry[],
  ): JsonlMigrationResult {
    const prior = this.db
      .prepare('SELECT content_hash FROM memory_imports WHERE source_path = ?')
      .get(sourcePath);
    if (prior?.content_hash === contentHash) {
      this.adoptLegacyJsonlLineage(sourcePath, contentHash, entries);
      return { sourcePresent: true, imported: 0, existing: 0, skipped: true };
    }

    return this.transaction(() => {
      let imported = 0;
      let existing = 0;
      const importedAt = new Date().toISOString();
      const lineage: MemoryLineage = {
        kind: 'jsonl',
        source: sourcePath,
        contentHash,
        importedAt,
      };
      for (const entry of entries) {
        const result = this.insert(entry, true, lineage);
        if (Number(result.changes) > 0) imported++;
        else existing++;
      }
      this.adoptLegacyJsonlLineage(sourcePath, contentHash, entries);
      this.db
        .prepare(
          `INSERT INTO memory_imports(source_path, content_hash, imported_at)
           VALUES (?, ?, ?)
           ON CONFLICT(source_path) DO UPDATE SET
             content_hash = excluded.content_hash,
             imported_at = excluded.imported_at`,
        )
        .run(sourcePath, contentHash, importedAt);
      return { sourcePresent: true, imported, existing, skipped: false };
    });
  }

  private searchDenseCandidates(
    request: SparseRetrievalRequest,
    dense: DenseQuery,
  ): DenseCandidate[] {
    assertDenseContract(dense.contract);
    const query = normalizeDenseVector(dense.vector, dense.contract.dimensions);
    const sources = this.sparseSources();
    this.ensureSparseIndex(sources);
    this.ensureDenseSchema();
    const modelId = this.denseIndexReady(dense.contract, sources);
    if (!modelId) return [];

    const kinds = [...new Set(request.kinds)];
    if (kinds.length === 0 || request.limit <= 0) return [];
    const kindPlaceholders = kinds.map(() => '?').join(', ');
    const scope = retrievalScopeSql(request.scope, 'u');
    const rows = this.db
      .prepare(
        `SELECT u.*, e.vector
         FROM retrieval_embeddings e
         JOIN sparse_retrieval_units u
           ON u.unit_id = e.unit_id AND u.index_hash = e.index_hash
         LEFT JOIN memory_entries m ON m.id = u.memory_id
         WHERE e.model_id = ?
           AND e.status = 'ready'
           AND u.kind IN (${kindPlaceholders})
           AND ${scope.sql}
           AND (
             u.memory_id IS NULL OR (
               m.id IS NOT NULL AND m.index_status = 'ready' AND (
                 m.success_count + m.failure_count < 3 OR
                 m.failure_count * 2 < m.success_count + m.failure_count
               )
             )
           )`,
      )
      .all(modelId, ...kinds, ...scope.params);
    const scored = rows.flatMap((row) => {
      const vector = decodeDenseVector(row.vector, dense.contract.dimensions);
      if (!vector || !isL2Normalized(vector)) return [];
      return [{ row, score: dotProduct(query, vector) }];
    });
    scored.sort((left, right) => right.score - left.score || stringField(left.row, 'unit_id').localeCompare(stringField(right.row, 'unit_id')));

    const selected = kinds.length === 1 && kinds[0] === 'knowledge'
      ? reserveNonSyntheticKnowledge(scored, request.limit, ({ row }) => nullableStringField(row, 'source'))
      : scored.slice(0, request.limit);
    const memoryIds = selected
      .map(({ row }) => nullableStringField(row, 'memory_id'))
      .filter((id): id is string => id !== undefined);
    const memories = this.memoriesById(memoryIds);
    return selected.map(({ row, score }, index) => ({
      ...this.candidateFromRow(row, memories),
      denseRank: index + 1,
      denseScore: score,
    }));
  }

  private candidateFromRow(row: Record<string, unknown>, memories: Map<string, MemoryEntry>): Omit<SparseCandidate, 'lexicalRank' | 'lexicalScore'> {
    const memoryId = nullableStringField(row, 'memory_id');
    const headingPath = nullableStringField(row, 'heading_path');
    return {
      unitId: stringField(row, 'unit_id'),
      parentId: stringField(row, 'parent_id'),
      kind: stringField(row, 'kind') as SparseRetrievalKind,
      contentHash: stringField(row, 'content_hash'),
      indexHash: stringField(row, 'index_hash'),
      ...(nullableStringField(row, 'display_name')
        ? { name: nullableStringField(row, 'display_name') }
        : {}),
      ...(nullableStringField(row, 'source') ? { source: nullableStringField(row, 'source') } : {}),
      ...(nullableStringField(row, 'last_changed')
        ? { lastChanged: nullableStringField(row, 'last_changed') }
        : {}),
      ...(headingPath ? { headingPath: sparseHeadingPath(headingPath) } : {}),
      ...(memoryId && memories.get(memoryId) ? { memory: memories.get(memoryId)! } : {}),
      ...(nullableStringField(row, 'knowledge_chunk_id')
        ? { knowledgeChunkId: nullableStringField(row, 'knowledge_chunk_id') }
        : {}),
      retrievalText: stringField(row, 'dense_text'),
    };
  }

  private ensureDenseSchema(): void {
    this.ensureSparseSchema();
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS dense_embedding_models (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        version TEXT NOT NULL,
        dimensions INTEGER NOT NULL CHECK (dimensions > 0),
        input_semantics TEXT NOT NULL,
        normalization TEXT NOT NULL CHECK (normalization = 'l2'),
        encoding TEXT NOT NULL CHECK (encoding = 'float32-le-v1'),
        config_hash TEXT NOT NULL,
        active INTEGER NOT NULL CHECK (active IN (0, 1)),
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS retrieval_embeddings (
        unit_id TEXT NOT NULL,
        model_id TEXT NOT NULL REFERENCES dense_embedding_models(id) ON DELETE CASCADE,
        index_hash TEXT NOT NULL,
        vector BLOB NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('ready', 'error')),
        index_error TEXT,
        embedded_at TEXT NOT NULL,
        PRIMARY KEY(unit_id, model_id)
      );

      CREATE INDEX IF NOT EXISTS retrieval_embeddings_model
        ON retrieval_embeddings(model_id, status, unit_id);
    `);
    this.ensureColumn('dense_embedding_models', 'input_semantics', "TEXT NOT NULL DEFAULT 'symmetric-v1'");
  }

  private ensureRerankDiagnosticSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS retrieval_diagnostic_runs (
        id INTEGER PRIMARY KEY,
        query_hash TEXT NOT NULL,
        reranker_provider TEXT NOT NULL,
        reranker_model TEXT NOT NULL,
        reranker_version TEXT NOT NULL,
        policy_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('selected', 'empty', 'reranker_unavailable')),
        lexical_count INTEGER NOT NULL CHECK (lexical_count >= 0),
        dense_count INTEGER NOT NULL CHECK (dense_count >= 0),
        fused_count INTEGER NOT NULL CHECK (fused_count >= 0),
        candidate_count INTEGER NOT NULL CHECK (candidate_count >= 0),
        reranked_count INTEGER NOT NULL CHECK (reranked_count >= 0),
        selected_count INTEGER NOT NULL CHECK (selected_count >= 0),
        retrieval_duration_ms INTEGER NOT NULL CHECK (retrieval_duration_ms >= 0),
        rerank_duration_ms INTEGER NOT NULL CHECK (rerank_duration_ms >= 0),
        duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
        cache_hit INTEGER NOT NULL CHECK (cache_hit IN (0, 1)),
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS retrieval_candidate_diagnostics (
        run_id INTEGER NOT NULL REFERENCES retrieval_diagnostic_runs(id) ON DELETE CASCADE,
        unit_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('site_knowledge', 'working_strategy', 'route', 'knowledge')),
        lexical_rank INTEGER,
        lexical_score REAL,
        dense_rank INTEGER,
        dense_score REAL,
        fused_rank INTEGER,
        rrf_score REAL,
        rerank_rank INTEGER,
        rerank_score REAL,
        decision TEXT NOT NULL CHECK (decision IN ('selected', 'rejected')),
        reason TEXT NOT NULL CHECK (reason IN ('selected', 'below_relevance_threshold', 'selection_limit', 'reranker_unavailable')),
        PRIMARY KEY(run_id, unit_id)
      );

      CREATE INDEX IF NOT EXISTS retrieval_diagnostic_runs_created
        ON retrieval_diagnostic_runs(created_at DESC);
      CREATE INDEX IF NOT EXISTS retrieval_candidate_diagnostics_run
        ON retrieval_candidate_diagnostics(run_id, decision, reason);
    `);
    this.ensureColumn('retrieval_diagnostic_runs', 'lexical_count', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('retrieval_diagnostic_runs', 'dense_count', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('retrieval_diagnostic_runs', 'fused_count', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('retrieval_diagnostic_runs', 'retrieval_duration_ms', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('retrieval_diagnostic_runs', 'rerank_duration_ms', 'INTEGER NOT NULL DEFAULT 0');
  }

  private activateDenseModel(contract: DenseEmbeddingContract): string {
    const id = denseModelId(contract);
    const configHash = denseModelConfigHash(contract);
    this.transaction(() => {
      this.db.prepare('UPDATE dense_embedding_models SET active = 0 WHERE active = 1 AND id <> ?').run(id);
      this.db
        .prepare(
          `INSERT INTO dense_embedding_models(
             id, provider, model, version, dimensions, input_semantics, normalization, encoding, config_hash, active, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
           ON CONFLICT(id) DO UPDATE SET active = 1`,
        )
        .run(
          id,
          contract.provider,
          contract.model,
          contract.version,
          contract.dimensions,
          contract.inputSemantics,
          contract.normalization,
          contract.encoding,
          configHash,
          new Date().toISOString(),
        );
    });
    return id;
  }

  private denseIndexReady(contract: DenseEmbeddingContract, sources: readonly SparseSourceUnit[]): string | undefined {
    const modelId = denseModelId(contract);
    const model = this.db
      .prepare('SELECT config_hash FROM dense_embedding_models WHERE id = ? AND active = 1')
      .get(modelId);
    const state = this.db
      .prepare(
        `SELECT format_version, config_hash, source_digest, status
         FROM retrieval_index_state WHERE component = ?`,
      )
      .get(DENSE_RETRIEVAL_COMPONENT);
    const sourceDigest = denseSourceDigest(sources);
    const ready =
      model !== undefined &&
      state !== undefined &&
      stringField(model, 'config_hash') === denseModelConfigHash(contract) &&
      stringField(state, 'format_version') === DENSE_RETRIEVAL_VERSION &&
      stringField(state, 'config_hash') === denseModelConfigHash(contract) &&
      stringField(state, 'source_digest') === sourceDigest &&
      stringField(state, 'status') === 'ready' &&
      this.denseVectorsHealthy(modelId, sources, contract.dimensions);
    if (ready) return modelId;

    if (
      model !== undefined &&
      state &&
      stringField(state, 'config_hash') === denseModelConfigHash(contract) &&
      stringField(state, 'status') === 'ready'
    ) {
      this.transaction(() => {
        this.writeDenseIndexState(contract, sourceDigest, 'error', 'Dense vectors are missing or invalid.');
      });
    }
    return undefined;
  }

  private denseVectorsHealthy(
    modelId: string,
    sources: readonly SparseSourceUnit[],
    dimensions: number,
  ): boolean {
    const rows = this.db
      .prepare(
        `SELECT u.unit_id, u.index_hash, e.index_hash AS embedding_index_hash, e.vector, e.status
         FROM sparse_retrieval_units u
         LEFT JOIN retrieval_embeddings e ON e.unit_id = u.unit_id AND e.model_id = ?`,
      )
      .all(modelId);
    if (rows.length !== sources.length) return false;
    return rows.every((row) =>
      nullableStringField(row, 'embedding_index_hash') === stringField(row, 'index_hash') &&
      nullableStringField(row, 'status') === 'ready' &&
      isL2Normalized(decodeDenseVector(row.vector, dimensions)),
    );
  }

  private writeDenseIndexState(
    contract: DenseEmbeddingContract,
    sourceDigest: string,
    status: 'ready' | 'error',
    error: string | null,
  ): void {
    this.db
      .prepare(
        `INSERT INTO retrieval_index_state(
           component, format_version, config_hash, source_digest, generation, status, index_error, updated_at
         ) VALUES (?, ?, ?, ?, 1, ?, ?, ?)
         ON CONFLICT(component) DO UPDATE SET
           format_version = excluded.format_version,
           config_hash = excluded.config_hash,
           source_digest = excluded.source_digest,
           generation = retrieval_index_state.generation + 1,
           status = excluded.status,
           index_error = excluded.index_error,
           updated_at = excluded.updated_at`,
      )
      .run(
        DENSE_RETRIEVAL_COMPONENT,
        DENSE_RETRIEVAL_VERSION,
        denseModelConfigHash(contract),
        sourceDigest,
        status,
        error,
        new Date().toISOString(),
      );
  }

  private sparseSources(): SparseSourceUnit[] {
    const memories = this.db
      .prepare(`SELECT * FROM memory_entries WHERE index_status = 'ready' ORDER BY id ASC`)
      .all()
      .map((row) => this.toEntry(row));
    const sources: SparseSourceUnit[] = memories.map((entry) => {
      const route = entry.route;
      const title = route?.goal ?? entry.trigger ?? '';
      const body = route?.path ?? entry.text;
      return {
        unitId: `memory:${entry.id}`,
        parentId: `memory:${entry.id}`,
        kind: entry.kind,
        scopeKind: entry.kind === 'site_knowledge' ? 'origin' : 'account',
        origin: entry.origin,
        ...(entry.account ? { account: entry.account } : {}),
        ...(title ? { name: title } : {}),
        title: sparseIndexText(title),
        context: sparseIndexText(entry.kind === 'route' ? entry.trigger ?? '' : ''),
        body: sparseIndexText(body),
        denseText: denseMemoryText(entry),
        contentHash: memoryContentHash(entry),
        indexHash: memoryContentHash(entry),
        memoryId: entry.id,
      };
    });

    if (!this.tableExists('knowledge_documents') || !this.tableExists('knowledge_chunks')) return sources;
    const chunks = this.db
      .prepare(
        `SELECT c.id, c.document_id, c.heading_path, c.index_text, c.content_hash, c.index_hash,
                d.name, d.provenance_source, d.last_changed
         FROM knowledge_chunks c JOIN knowledge_documents d ON d.id = c.document_id
         WHERE d.index_status = 'ready'
         ORDER BY d.id ASC, c.ordinal ASC`,
      )
      .all();
    for (const row of chunks) {
      const name = stringField(row, 'name');
      const source = nullableStringField(row, 'provenance_source');
      const lastChanged = stringField(row, 'last_changed');
      const headingPath = sparseHeadingPath(stringField(row, 'heading_path'));
      sources.push({
        unitId: `knowledge:${stringField(row, 'id')}`,
        parentId: `knowledge-document:${stringField(row, 'document_id')}`,
        kind: 'knowledge',
        scopeKind: 'global',
        name,
        ...(source ? { source } : {}),
        lastChanged,
        headingPath,
        title: sparseIndexText(name),
        context: sparseIndexText([source, ...headingPath].filter(Boolean).join(' ')),
        body: sparseIndexText(stringField(row, 'index_text')),
        denseText: stringField(row, 'index_text').normalize('NFKC').trim(),
        contentHash: stringField(row, 'content_hash'),
        indexHash: stringField(row, 'index_hash'),
        knowledgeChunkId: stringField(row, 'id'),
      });
    }
    return sources;
  }

  private ensureSparseIndex(sources: readonly SparseSourceUnit[]): void {
    this.ensureSparseSchema();
    const sourceDigest = sparseSourceDigest(sources);
    const state = this.db
      .prepare(
        `SELECT format_version, config_hash, source_digest, status
         FROM retrieval_index_state WHERE component = ?`,
      )
      .get(SPARSE_RETRIEVAL_COMPONENT);
    const count = this.db.prepare('SELECT count(*) AS count FROM sparse_retrieval_units').get();
    const current =
      state &&
      count &&
      stringField(state, 'format_version') === SPARSE_RETRIEVAL_VERSION &&
      stringField(state, 'config_hash') === SPARSE_RETRIEVAL_CONFIG_HASH &&
      stringField(state, 'source_digest') === sourceDigest &&
      stringField(state, 'status') === 'ready' &&
      numberField(count, 'count') === sources.length &&
      this.sparseIndexHealthy();
    if (current) return;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM sparse_retrieval_units').run();
      this.db.prepare("INSERT INTO sparse_retrieval_fts(sparse_retrieval_fts) VALUES ('delete-all')").run();
      const insertUnit = this.db.prepare(
        `INSERT INTO sparse_retrieval_units(
           unit_rowid, unit_id, parent_id, kind, scope_kind, origin, account,
           display_name, source, last_changed, heading_path,
           title, context, body, dense_text, content_hash, index_hash, memory_id, knowledge_chunk_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertFts = this.db.prepare(
        'INSERT INTO sparse_retrieval_fts(rowid, title, context, body) VALUES (?, ?, ?, ?)',
      );
      sources.forEach((source, index) => {
        const rowid = index + 1;
        insertUnit.run(
          rowid,
          source.unitId,
          source.parentId,
          source.kind,
          source.scopeKind,
          source.origin ?? null,
          source.account ?? null,
          source.name ?? null,
          source.source ?? null,
          source.lastChanged ?? null,
          source.headingPath ? JSON.stringify(source.headingPath) : null,
          source.title,
          source.context,
          source.body,
          source.denseText,
          source.contentHash,
          source.indexHash,
          source.memoryId ?? null,
          source.knowledgeChunkId ?? null,
        );
        insertFts.run(rowid, source.title, source.context, source.body);
      });
      this.db
        .prepare(
          `INSERT INTO retrieval_index_state(
             component, format_version, config_hash, source_digest, generation, status, index_error, updated_at
           ) VALUES (?, ?, ?, ?, 1, 'ready', NULL, ?)
           ON CONFLICT(component) DO UPDATE SET
             format_version = excluded.format_version,
             config_hash = excluded.config_hash,
             source_digest = excluded.source_digest,
             generation = retrieval_index_state.generation + 1,
             status = 'ready',
             index_error = NULL,
             updated_at = excluded.updated_at`,
        )
        .run(
          SPARSE_RETRIEVAL_COMPONENT,
          SPARSE_RETRIEVAL_VERSION,
          SPARSE_RETRIEVAL_CONFIG_HASH,
          sourceDigest,
          new Date().toISOString(),
        );
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private ensureSparseSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS retrieval_index_state (
        component TEXT PRIMARY KEY,
        format_version TEXT NOT NULL,
        config_hash TEXT NOT NULL,
        source_digest TEXT NOT NULL,
        generation INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('ready', 'error')),
        index_error TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sparse_retrieval_units (
        unit_rowid INTEGER PRIMARY KEY,
        unit_id TEXT NOT NULL UNIQUE,
        parent_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('site_knowledge', 'working_strategy', 'route', 'knowledge')),
        scope_kind TEXT NOT NULL CHECK (scope_kind IN ('global', 'origin', 'account')),
        origin TEXT,
        account TEXT,
        display_name TEXT,
        source TEXT,
        last_changed TEXT,
        heading_path TEXT,
        title TEXT NOT NULL,
        context TEXT NOT NULL,
        body TEXT NOT NULL,
        dense_text TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        index_hash TEXT NOT NULL,
        memory_id TEXT UNIQUE,
        knowledge_chunk_id TEXT UNIQUE,
        CHECK (
          (memory_id IS NOT NULL AND knowledge_chunk_id IS NULL) OR
          (memory_id IS NULL AND knowledge_chunk_id IS NOT NULL)
        ),
        CHECK (
          (scope_kind = 'global' AND origin IS NULL AND account IS NULL) OR
          (scope_kind = 'origin' AND origin IS NOT NULL AND account IS NULL) OR
          (scope_kind = 'account' AND origin IS NOT NULL AND account IS NOT NULL)
        )
      );

      CREATE INDEX IF NOT EXISTS sparse_retrieval_units_scope
        ON sparse_retrieval_units(kind, scope_kind, origin, account);

      CREATE VIRTUAL TABLE IF NOT EXISTS sparse_retrieval_fts USING fts5(
        title, context, body,
        content = '',
        tokenize = 'unicode61 remove_diacritics 2'
      );
    `);
    this.ensureColumn('sparse_retrieval_units', 'dense_text', "TEXT NOT NULL DEFAULT ''");
  }

  private sparseIndexHealthy(): boolean {
    try {
      this.db.prepare("INSERT INTO sparse_retrieval_fts(sparse_retrieval_fts) VALUES ('integrity-check')").run();
      return true;
    } catch {
      return false;
    }
  }

  private tableExists(name: string): boolean {
    return this.db
      .prepare(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .get(name) !== undefined;
  }

  private memoriesById(ids: readonly string[]): Map<string, MemoryEntry> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map();
    const rows = this.db
      .prepare(`SELECT * FROM memory_entries WHERE id IN (${unique.map(() => '?').join(', ')})`)
      .all(...unique);
    return new Map(rows.map((row) => {
      const entry = this.toEntry(row);
      return [entry.id, entry] as const;
    }));
  }

  private insert(entry: MemoryEntry, ignoreConflict = false, lineage = RUNTIME_MEMORY_LINEAGE) {
    const route = entry.route;
    return this.db
      .prepare(
        `INSERT ${ignoreConflict ? 'OR IGNORE ' : ''}INTO memory_entries(
          id, kind, origin, account, text, trigger, content_hash,
          provenance_kind, provenance_source, provenance_content_hash, provenance_imported_at,
          index_status, index_error, learned_at, times_seen,
          success_count, failure_count, route_goal, route_path, route_landmarks, route_captured_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        entry.kind,
        entry.origin,
        entry.account ?? null,
        entry.text,
        entry.trigger ?? null,
        memoryContentHash(entry),
        lineage.kind,
        lineage.source,
        lineage.contentHash ?? null,
        lineage.importedAt ?? null,
        entry.learnedAt,
        entry.timesSeen,
        entry.successCount,
        entry.failureCount,
        route?.goal ?? null,
        route?.path ?? null,
        route ? JSON.stringify(route.landmarks) : null,
        route?.capturedAt ?? null,
      );
  }

  /** Fill metadata added after the initial SQLite cutover without rewriting records. */
  private backfillMemoryMetadata(): void {
    const rows = this.db
      .prepare(
        `SELECT * FROM memory_entries
         WHERE content_hash = '' OR provenance_kind = '' OR provenance_source = '' OR index_status = ''`,
      )
      .all();
    if (rows.length === 0) return;
    this.transaction(() => {
      for (const row of rows) {
        const id = stringField(row, 'id');
        try {
          const entry = this.toEntry(row);
          this.db
            .prepare(
              `UPDATE memory_entries SET
                 content_hash = ?,
                 provenance_kind = CASE WHEN provenance_kind = '' THEN 'legacy' ELSE provenance_kind END,
                 provenance_source = CASE WHEN provenance_source = '' THEN 'legacy://sqlite' ELSE provenance_source END,
                 index_status = 'ready',
                 index_error = NULL
               WHERE id = ?`,
            )
            .run(memoryContentHash(entry), id);
        } catch (error) {
          this.db
            .prepare(`UPDATE memory_entries SET index_status = 'error', index_error = ? WHERE id = ?`)
            .run(error instanceof Error ? error.message : 'Memory metadata could not be reconstructed.', id);
        }
      }
    });
  }

  private adoptLegacyJsonlLineage(
    sourcePath: string,
    contentHash: string,
    entries: readonly MemoryEntry[],
  ): void {
    if (entries.length === 0) return;
    const importedAt = new Date().toISOString();
    const update = this.db.prepare(
      `UPDATE memory_entries SET
         provenance_kind = 'jsonl',
         provenance_source = ?,
         provenance_content_hash = ?,
         provenance_imported_at = ?
       WHERE id = ? AND provenance_kind = 'legacy'`,
    );
    for (const entry of entries) update.run(sourcePath, contentHash, importedAt, entry.id);
  }

  private refreshMemoryMetadata(id: string): void {
    const row = this.db.prepare('SELECT * FROM memory_entries WHERE id = ?').get(id);
    if (!row) return;
    try {
      const entry = this.toEntry(row);
      this.db
        .prepare(`UPDATE memory_entries SET content_hash = ?, index_status = 'ready', index_error = NULL WHERE id = ?`)
        .run(memoryContentHash(entry), id);
    } catch (error) {
      this.db
        .prepare(`UPDATE memory_entries SET index_status = 'error', index_error = ? WHERE id = ?`)
        .run(error instanceof Error ? error.message : 'Memory metadata could not be refreshed.', id);
    }
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all();
    if (columns.some((row) => stringField(row, 'name') === column)) return;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  private readAll(): MemoryEntry[] {
    return this.read('SELECT * FROM memory_entries ORDER BY learned_at DESC, sequence ASC');
  }

  private read(sql: string, ...params: Array<string | number | null>): MemoryEntry[] {
    return this.db.prepare(sql).all(...params).map((row) => this.toEntry(row));
  }

  private toEntry(row: Record<string, unknown>): MemoryEntry {
    const kind = stringField(row, 'kind') as MemoryEntry['kind'];
    const base: MemoryEntry = {
      id: stringField(row, 'id'),
      kind,
      origin: stringField(row, 'origin'),
      ...(nullableStringField(row, 'account') ? { account: nullableStringField(row, 'account')! } : {}),
      text: stringField(row, 'text'),
      ...(nullableStringField(row, 'trigger') ? { trigger: nullableStringField(row, 'trigger')! } : {}),
      learnedAt: stringField(row, 'learned_at'),
      timesSeen: numberField(row, 'times_seen'),
      successCount: numberField(row, 'success_count'),
      failureCount: numberField(row, 'failure_count'),
    };

    if (kind !== 'route') return base;
    const landmarks = parseLandmarks(nullableStringField(row, 'route_landmarks'));
    return {
      ...base,
      route: {
        goal: stringField(row, 'route_goal'),
        path: stringField(row, 'route_path'),
        landmarks,
        capturedAt: stringField(row, 'route_captured_at'),
      },
    };
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}

/**
 * Migrate a readable JSONL memory file into SQLite.
 *
 * Invalid JSONL lines stay invalid and are excluded exactly as the legacy
 * store did; their absence is never mistaken for a successful import count.
 */
export async function migrateJsonlMemoryStore(
  sourcePath: string,
  target: SqliteMemoryStore,
): Promise<JsonlMigrationResult> {
  let raw: string;
  try {
    raw = await readFile(sourcePath, 'utf8');
  } catch {
    return { sourcePresent: false, imported: 0, existing: 0, skipped: true };
  }

  const contentHash = createHash('sha256').update(raw).digest('hex');
  const entries = await new JsonlMemoryStore(sourcePath).all();
  return target.importLegacyJsonl(sourcePath, contentHash, entries);
}

/**
 * Preserve raw text while adding stable CJK bigrams and compact identifiers.
 * `unicode61` alone treats an uninterrupted Chinese sentence as one token;
 * the appended tokens make short field names and embedded terms searchable.
 */
function sparseIndexText(text: string): string {
  const normalized = text.normalize('NFKC').toLowerCase();
  return `${normalized}\n${sparseTerms(normalized).join(' ')}`.trim();
}

/** Compile user text into quoted FTS5 terms; raw user text is never MATCH syntax. */
function sparseMatchQuery(query: string): string {
  const normalized = query.normalize('NFKC').toLowerCase();
  const groups: string[] = [];
  for (const run of normalized.matchAll(/[\p{Script=Han}]+/gu)) {
    const chars = [...run[0]!];
    const terms = chars.length === 1
      ? chars
      : chars.slice(0, -1).map((char, index) => `${char}${chars[index + 1]!}`);
    if (terms.length > 0) groups.push(`(${terms.map(sparseQuote).join(' AND ')})`);
  }
  for (const token of normalized.matchAll(/[\p{L}\p{N}]+(?:[-_./][\p{L}\p{N}]+)*/gu)) {
    const terms = sparseIdentifierTerms(token[0]!);
    if (terms.length > 0) groups.push(`(${terms.map(sparseQuote).join(' OR ')})`);
  }
  return groups.join(' OR ');
}

function sparseTerms(text: string): string[] {
  const terms = new Set<string>();
  for (const run of text.matchAll(/[\p{Script=Han}]+/gu)) {
    const chars = [...run[0]!];
    if (chars.length === 1) terms.add(chars[0]!);
    for (let index = 0; index < chars.length - 1; index++) {
      terms.add(`${chars[index]!}${chars[index + 1]!}`);
    }
  }
  for (const token of text.matchAll(/[\p{L}\p{N}]+(?:[-_./][\p{L}\p{N}]+)*/gu)) {
    for (const term of sparseIdentifierTerms(token[0]!)) terms.add(term);
  }
  return [...terms];
}

function sparseIdentifierTerms(token: string): string[] {
  const compact = token.replace(/[^\p{L}\p{N}]/gu, '');
  const parts = token.split(/[-_./]+/).filter(Boolean);
  return [...new Set([token, compact, ...parts].filter((term) => term.length > 0))];
}

function sparseQuote(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

/**
 * Synthetic conflict fixtures must remain searchable, but cannot crowd every
 * sourced document out of a bounded knowledge candidate pool. Reserve half of
 * the pool for non-synthetic provenance, then fill the rest by retrieval rank.
 */
function reserveNonSyntheticKnowledge<T>(
  ranked: readonly T[],
  limit: number,
  sourceOf: (item: T) => string | undefined,
): T[] {
  const reserved = ranked
    .filter((item) => !sourceOf(item)?.startsWith('synthetic://'))
    .slice(0, Math.ceil(limit / 2));
  const selected = new Set(reserved);
  return [...reserved, ...ranked.filter((item) => !selected.has(item))].slice(0, limit);
}

function sparseSourceDigest(sources: readonly SparseSourceUnit[]): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        sources.map((source) => ({
          unitId: source.unitId,
          parentId: source.parentId,
          kind: source.kind,
          scopeKind: source.scopeKind,
          origin: source.origin ?? null,
          account: source.account ?? null,
          name: source.name ?? null,
          source: source.source ?? null,
          lastChanged: source.lastChanged ?? null,
          headingPath: source.headingPath ?? [],
          denseText: source.denseText,
          contentHash: source.contentHash,
          indexHash: source.indexHash,
        })),
      ),
    )
    .digest('hex');
}

function denseSourceDigest(sources: readonly SparseSourceUnit[]): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        sources.map((source) => ({
          unitId: source.unitId,
          indexHash: source.indexHash,
          denseText: source.denseText,
        })),
      ),
    )
    .digest('hex');
}

function denseMemoryText(entry: MemoryEntry): string {
  if (entry.kind === 'route' && entry.route) {
    return [entry.route.goal, entry.route.path].join('\n').normalize('NFKC').trim();
  }
  return [entry.trigger, entry.text].filter((part): part is string => Boolean(part && part.trim())).join('\n').normalize('NFKC').trim();
}

function retrievalScopeSql(scope: SparseRetrievalScope, alias: string): { sql: string; params: string[] } {
  if (scope.account.status === 'identified') {
    return {
      sql:
        `(${alias}.scope_kind = 'global' OR ` +
        `(${alias}.scope_kind = 'origin' AND ${alias}.origin = ?) OR ` +
        `(${alias}.scope_kind = 'account' AND ${alias}.origin = ? AND ${alias}.account = ?))`,
      params: [scope.origin, scope.origin, scope.account.id],
    };
  }
  return {
    sql: `(${alias}.scope_kind = 'global' OR (${alias}.scope_kind = 'origin' AND ${alias}.origin = ?))`,
    params: [scope.origin],
  };
}

function assertDenseContract(contract: DenseEmbeddingContract): void {
  if (
    !contract.provider.trim() ||
    !contract.model.trim() ||
    !contract.version.trim() ||
    !Number.isSafeInteger(contract.dimensions) ||
    contract.dimensions <= 0 ||
    !['symmetric-v1', 'query-document-v1'].includes(contract.inputSemantics) ||
    contract.normalization !== 'l2' ||
    contract.encoding !== 'float32-le-v1'
  ) {
    throw new Error('Invalid dense embedding contract.');
  }
}

function denseModelConfigHash(contract: DenseEmbeddingContract): string {
  return createHash('sha256')
    .update(JSON.stringify({
      provider: contract.provider,
      model: contract.model,
      version: contract.version,
      dimensions: contract.dimensions,
      inputSemantics: contract.inputSemantics,
      normalization: contract.normalization,
      encoding: contract.encoding,
    }))
    .digest('hex');
}

function denseModelId(contract: DenseEmbeddingContract): string {
  return denseModelConfigHash(contract);
}

function normalizeDenseVector(vector: Float32Array, dimensions: number): Float32Array {
  if (vector.length !== dimensions) throw new Error('Embedding vector dimensions do not match its contract.');
  let squaredNorm = 0;
  for (const value of vector) {
    if (!Number.isFinite(value)) throw new Error('Embedding vector contained a non-finite value.');
    squaredNorm += value * value;
  }
  if (!Number.isFinite(squaredNorm) || squaredNorm <= 0) throw new Error('Embedding vector had zero norm.');
  const inverseNorm = 1 / Math.sqrt(squaredNorm);
  const normalized = new Float32Array(vector.length);
  for (let index = 0; index < vector.length; index++) normalized[index] = vector[index]! * inverseNorm;
  return normalized;
}

function encodeDenseVector(vector: Float32Array): Uint8Array {
  const bytes = new Uint8Array(vector.length * Float32Array.BYTES_PER_ELEMENT);
  const view = new DataView(bytes.buffer);
  vector.forEach((value, index) => view.setFloat32(index * Float32Array.BYTES_PER_ELEMENT, value, true));
  return bytes;
}

function decodeDenseVector(value: unknown, dimensions: number): Float32Array | undefined {
  if (!(value instanceof Uint8Array) || value.byteLength !== dimensions * Float32Array.BYTES_PER_ELEMENT) return undefined;
  const view = new DataView(value.buffer, value.byteOffset, value.byteLength);
  const vector = new Float32Array(dimensions);
  for (let index = 0; index < dimensions; index++) vector[index] = view.getFloat32(index * Float32Array.BYTES_PER_ELEMENT, true);
  return vector;
}

function isL2Normalized(vector: Float32Array | undefined): vector is Float32Array {
  if (!vector || vector.length === 0) return false;
  let squaredNorm = 0;
  for (const value of vector) {
    if (!Number.isFinite(value)) return false;
    squaredNorm += value * value;
  }
  return Number.isFinite(squaredNorm) && Math.abs(squaredNorm - 1) < 0.002;
}

function dotProduct(left: Float32Array, right: Float32Array): number {
  let score = 0;
  for (let index = 0; index < left.length; index++) score += left[index]! * right[index]!;
  return score;
}

function fuseCandidates(lexical: readonly SparseCandidate[], dense: readonly DenseCandidate[]): HybridCandidate[] {
  const fused = new Map<string, HybridCandidate>();
  for (const candidate of lexical) {
    fused.set(candidate.unitId, {
      ...candidate,
      fusedRank: 0,
      rrfScore: 1 / (RRF_K + candidate.lexicalRank),
    });
  }
  for (const candidate of dense) {
    const previous = fused.get(candidate.unitId);
    if (previous) {
      previous.denseRank = candidate.denseRank;
      previous.denseScore = candidate.denseScore;
      previous.rrfScore += 1 / (RRF_K + candidate.denseRank);
      continue;
    }
    fused.set(candidate.unitId, {
      ...candidate,
      fusedRank: 0,
      rrfScore: 1 / (RRF_K + candidate.denseRank),
    });
  }
  return [...fused.values()]
    .sort((left, right) => {
      const score = right.rrfScore - left.rrfScore;
      if (score !== 0) return score;
      const bestRank = Math.min(left.lexicalRank ?? Infinity, left.denseRank ?? Infinity) -
        Math.min(right.lexicalRank ?? Infinity, right.denseRank ?? Infinity);
      if (bestRank !== 0) return bestRank;
      return left.unitId.localeCompare(right.unitId);
    })
    .map((candidate, index) => ({ ...candidate, fusedRank: index + 1 }));
}

function sparseHeadingPath(raw: string): string[] {
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : [];
  } catch {
    return [];
  }
}

/** Compare texts ignoring case and surrounding whitespace. */
function normalize(text: string): string {
  return text.trim().toLowerCase();
}

/**
 * Hash precisely the fields that change the evidence a retriever may see.
 * Usage counters and timestamps affect ranking/recency, not the content of a
 * memory, so they deliberately do not invalidate a future vector or chunk.
 */
function memoryContentHash(entry: MemoryEntry): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        id: entry.id,
        kind: entry.kind,
        origin: entry.origin,
        account: entry.account ?? null,
        text: entry.text,
        trigger: entry.trigger ?? null,
        route: entry.route
          ? {
              goal: entry.route.goal,
              path: entry.route.path,
              landmarks: entry.route.landmarks,
              capturedAt: entry.route.capturedAt,
            }
          : null,
      }),
    )
    .digest('hex');
}

/**
 * Should this memory be recalled, based on its success/failure history?
 *
 * New memories (fewer than 3 uses) are always recalled — they need chances to
 * prove themselves. Established memories with a failure rate over 50% are
 * filtered out: they hurt more than they help.
 */
function shouldRecall(entry: MemoryEntry): boolean {
  const success = entry.successCount ?? 0;
  const failure = entry.failureCount ?? 0;
  const total = success + failure;

  if (total < 3) return true; // New memory, give it chances
  const failureRate = failure / total;
  return failureRate < 0.5; // Stop recalling if it fails more than it succeeds
}

/** A line has to carry the fields recall depends on, or it is not usable. */
function isValid(entry: MemoryEntry): boolean {
  const base =
    typeof entry?.id === 'string' &&
    typeof entry?.text === 'string' &&
    entry.text.trim() !== '' &&
    typeof entry?.origin === 'string' &&
    (entry.kind === 'site_knowledge' ||
      entry.kind === 'working_strategy' ||
      entry.kind === 'route') &&
    typeof entry?.learnedAt === 'string';
  if (!base) return false;

  // A route without landmarks has no expiry check, and a hand-edited or
  // half-written one is exactly the case that would sail through as
  // "always valid". Dropping the line is the safe reading.
  if (entry.kind === 'route') {
    const r = entry.route;
    return (
      !!r &&
      typeof r.goal === 'string' &&
      r.goal.trim() !== '' &&
      typeof r.path === 'string' &&
      r.path.trim() !== '' &&
      typeof r.capturedAt === 'string' &&
      Array.isArray(r.landmarks) &&
      r.landmarks.length > 0 &&
      r.landmarks.every(
        (l) => typeof l?.role === 'string' && typeof l?.name === 'string' && l.name.trim() !== '',
      )
    );
  }
  return true;
}

/** Read a required text column from a row written by SqliteMemoryStore itself. */
function stringField(row: Record<string, unknown>, name: string): string {
  const value = row[name];
  if (typeof value !== 'string') {
    throw new Error(`SQLite memory row is missing ${name}.`);
  }
  return value;
}

/** Read an optional text column from a SQLite result row. */
function nullableStringField(row: Record<string, unknown>, name: string): string | undefined {
  const value = row[name];
  return typeof value === 'string' ? value : undefined;
}

/** SQLite returns numbers here, but preserve an explicit failure for a corrupt file. */
function numberField(row: Record<string, unknown>, name: string): number {
  const value = row[name];
  const number = typeof value === 'bigint' ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isFinite(number)) {
    throw new Error(`SQLite memory row is missing ${name}.`);
  }
  return number;
}

/** A malformed route is unsafe to recall, so a corrupt SQLite file fails closed. */
function parseLandmarks(raw: string | undefined): RouteDetail['landmarks'] {
  if (!raw) throw new Error('SQLite route row is missing landmarks.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('SQLite route row has invalid landmarks.');
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    !parsed.every(
      (landmark) =>
        typeof landmark?.role === 'string' &&
        typeof landmark?.name === 'string' &&
        landmark.name.trim() !== '',
    )
  ) {
    throw new Error('SQLite route row has invalid landmarks.');
  }
  return parsed as RouteDetail['landmarks'];
}
