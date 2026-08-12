import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { readFile, readdir, writeFile, mkdir, stat } from 'node:fs/promises';
import { join, basename, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  KNOWLEDGE_ADJACENT_CONTEXT_TOKENS,
  KNOWLEDGE_CHUNK_HARD_MAX_TOKENS,
  KNOWLEDGE_CHUNK_OVERLAP_TOKENS,
  KNOWLEDGE_CHUNK_TARGET_TOKENS,
  KNOWLEDGE_CONTEXT_PREFIX_TOKENS,
  chunkKnowledgeDocument,
  type KnowledgeChunkDraft,
} from './chunking.js';
import {
  parseKnowledgeDocument,
  parseKnowledgeDocumentResult,
  type KnowledgeDoc,
} from './documentParser.js';

/**
 * Task template metadata, extracted from frontmatter.
 *
 * Templates are markdown files, not JSONL entries. Human editability is the
 * priority: a user with no programming knowledge should be able to open the
 * file, read what it says, and change it.
 */
export interface TemplateMeta {
  /** Template name (matches the filename without .md). */
  name: string;
  /** One-line: what this template accomplishes. */
  goal: string;
  /**
   * Provenance: which account, which site, when. Optional because nothing reads
   * them — see `parseFrontmatter` for why absence must not hide the template.
   */
  account?: string;
  origin?: string;
  capturedAt?: string;
  /** Stable ids of page capabilities this task actually used when taught. */
  capabilities?: string[];
}

/**
 * A complete template: metadata + the full markdown body (route, field
 * mappings, known pitfalls).
 */
export interface Template {
  meta: TemplateMeta;
  /** Full markdown content including frontmatter. */
  content: string;
}

/**
 * Retrieval-only view. It deliberately exposes contextual index text rather
 * than a model-ready evidence body.
 */
export interface KnowledgeRetrievalChunk {
  id: string;
  name: string;
  source: string;
  lastChanged: string;
  ordinal: number;
  headingPath: string[];
  indexText: string;
  contentHash: string;
  indexHash: string;
  tokenCount: number;
}

/**
 * Model-ready evidence view. `indexText` and neighbor excerpts are absent by
 * construction, so retrieval scaffolding cannot be quoted as source text.
 */
export interface KnowledgeEvidenceChunk {
  id: string;
  name: string;
  source: string;
  lastChanged: string;
  ordinal: number;
  headingPath: string[];
  body: string;
  contentHash: string;
  tokenCount: number;
}

/** Outcome of a deterministic Markdown → SQLite knowledge synchronization. */
export interface KnowledgeSyncResult {
  documents: number;
  chunks: number;
  changedSources: number;
  deletedSources: number;
  generation: number;
}

/** State of the current derived knowledge index after an integrity check. */
export interface DerivedIndexResult {
  component: 'knowledge-chunks';
  generation: number;
  sourceDigest: string;
  documents: number;
  chunks: number;
  rebuilt: boolean;
}

/**
 * Compatibility contract for vectors written by a future embedding provider.
 * The provider is deliberately metadata-only here: R1 does not call an
 * embedding API or choose a retrieval ranking algorithm.
 */
export interface EmbeddingModel {
  provider: string;
  model: string;
  dimensions: number;
  version: string;
  normalization: 'none' | 'l2';
}

export interface RegisteredEmbeddingModel extends EmbeddingModel {
  id: string;
}

interface IndexedKnowledgeSource {
  id: string;
  name: string;
  relativePath: string;
  source: string | null;
  lastChanged: string;
  contentHash: string;
  status: 'ready' | 'error';
  error: string | null;
  chunks?: KnowledgeChunkDraft[];
}

const KNOWLEDGE_CHUNK_COMPONENT = 'knowledge-chunks';
const KNOWLEDGE_CHUNK_VERSION = 'markdown-structure-v2';
const KNOWLEDGE_CHUNK_CONFIG_HASH = hash(
  JSON.stringify({
    version: KNOWLEDGE_CHUNK_VERSION,
    targetTokens: KNOWLEDGE_CHUNK_TARGET_TOKENS,
    hardMaxTokens: KNOWLEDGE_CHUNK_HARD_MAX_TOKENS,
    overlapTokens: KNOWLEDGE_CHUNK_OVERLAP_TOKENS,
    contextualPrefixTokens: KNOWLEDGE_CONTEXT_PREFIX_TOKENS,
    adjacentContextTokens: KNOWLEDGE_ADJACENT_CONTEXT_TOKENS,
  }),
);
const KNOWLEDGE_SOURCE_COMPONENT = 'knowledge-sources';
const KNOWLEDGE_SOURCE_VERSION = 'markdown-source-v1';
const KNOWLEDGE_SOURCE_CONFIG_HASH = hash('frontmatter-source-v1');
const EMBEDDING_COMPATIBILITY_COMPONENT = 'embedding-compatibility';
const EMBEDDING_COMPATIBILITY_VERSION = 'embedding-contract-v1';

/**
 * Template storage: reads and writes markdown files under
 * `memory/templates/<account>/`.
 *
 * Unlike corrections and routes (JSONL entries in a single file), templates
 * are individual markdown files. This trades query convenience for human
 * editability: any text editor can open and modify a template, no parsing
 * needed.
 *
 * File naming: `<template-name>.md`. The name in frontmatter must match the
 * filename (without extension).
 */
export class TemplateStore {
  private readonly knowledgeDb: DatabaseSync | undefined;

  constructor(private readonly baseDir: string, databasePath?: string) {
    if (!databasePath) return;
    mkdirSync(dirname(databasePath), { recursive: true });
    this.knowledgeDb = new DatabaseSync(databasePath);
    this.knowledgeDb.exec(`
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS knowledge_documents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        relative_path TEXT NOT NULL UNIQUE,
        provenance_source TEXT,
        last_changed TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        index_status TEXT NOT NULL CHECK (index_status IN ('ready', 'error')),
        index_error TEXT,
        indexed_generation INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS knowledge_chunks (
        id TEXT PRIMARY KEY,
        document_id TEXT NOT NULL REFERENCES knowledge_documents(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL,
        body TEXT NOT NULL,
        index_text TEXT NOT NULL,
        heading_path TEXT NOT NULL,
        context_before TEXT NOT NULL,
        context_after TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        index_hash TEXT NOT NULL,
        chunker_version TEXT NOT NULL,
        token_count INTEGER NOT NULL,
        UNIQUE(document_id, chunker_version, ordinal)
      );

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

      CREATE TABLE IF NOT EXISTS embedding_models (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        dimensions INTEGER NOT NULL,
        version TEXT NOT NULL,
        normalization TEXT NOT NULL CHECK (normalization IN ('none', 'l2')),
        config_hash TEXT NOT NULL,
        active INTEGER NOT NULL CHECK (active IN (0, 1)),
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chunk_embeddings (
        chunk_id TEXT NOT NULL REFERENCES knowledge_chunks(id) ON DELETE CASCADE,
        model_id TEXT NOT NULL REFERENCES embedding_models(id) ON DELETE CASCADE,
        index_hash TEXT NOT NULL,
        vector BLOB NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('ready', 'error')),
        index_error TEXT,
        embedded_at TEXT NOT NULL,
        PRIMARY KEY(chunk_id, model_id)
      );
    `);
    this.ensureColumn('knowledge_chunks', 'index_hash', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('knowledge_chunks', 'heading_path', "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn('knowledge_chunks', 'context_before', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('knowledge_chunks', 'context_after', "TEXT NOT NULL DEFAULT ''");
  }

  /**
   * The directory holding one account's templates.
   *
   * The account key is a Chrome profile *path*, so it cannot be used as a
   * directory name directly: on Windows it carries a drive colon, and `join`
   * flattens it into `C:D盘Project…`, which `mkdir` refuses. Templates were
   * therefore unwritable and unreadable on Windows under the default profile —
   * every `read` hit the `catch` and returned undefined, which reads exactly
   * like "no such template".
   *
   * Slugging keeps the account scoping (two profiles stay two accounts) while
   * making the name legal everywhere. The basename leads so the directory is
   * still recognisable, and a short hash of the full path keeps two profiles
   * with the same basename apart.
   */
  private accountDir(account: string): string {
    const name = basename(account) || 'default';
    const safe = name.replace(/[^a-zA-Z0-9._一-龥-]/g, '-');
    let hash = 0;
    for (let i = 0; i < account.length; i++) {
      hash = (hash * 31 + account.charCodeAt(i)) >>> 0;
    }
    return join(this.baseDir, 'templates', `${safe}-${hash.toString(36)}`);
  }

  /**
   * List all templates for an account.
   *
   * Returns metadata only (parsed from frontmatter). To get the full content,
   * call `read()` with the template name.
   */
  async list(account: string): Promise<TemplateMeta[]> {
    const accountDir = this.accountDir(account);
    let files: string[];
    try {
      files = await readdir(accountDir);
    } catch {
      // Directory doesn't exist yet → no templates
      return [];
    }

    const templates: TemplateMeta[] = [];
    for (const file of files) {
      if (!file.endsWith('.md')) continue;
      const filePath = join(accountDir, file);
      const content = await readFile(filePath, 'utf8');
      const meta = parseFrontmatter(content);
      if (meta) {
        templates.push(meta);
      }
    }

    return templates;
  }

  /**
   * Read one template by name.
   *
   * Returns the full template (metadata + content), or undefined if not found.
   */
  async read(account: string, name: string): Promise<Template | undefined> {
    const filePath = join(this.accountDir(account), `${name}.md`);
    try {
      const content = await readFile(filePath, 'utf8');
      const meta = parseFrontmatter(content);
      if (!meta) return undefined;
      return { meta, content };
    } catch {
      return undefined;
    }
  }

  /**
   * Write a template.
   *
   * The content must be valid markdown with frontmatter. This does not parse
   * or validate the body sections (route, field mappings, pitfalls) — those
   * are natural language and meant for the model to read, not for code to
   * parse.
   *
   * Overwrites if a template with this name already exists.
   */
  async write(account: string, name: string, content: string): Promise<void> {
    const accountDir = this.accountDir(account);
    await mkdir(accountDir, { recursive: true });
    const filePath = join(accountDir, `${name}.md`);
    await writeFile(filePath, content, 'utf8');
  }

  /**
   * Every knowledge document, metadata only.
   *
   * Feeds the catalogue the model sees each round, so bodies are deliberately
   * not read: the whole point is that a name and a source cost tens of tokens
   * while the corpus costs thousands.
   *
   * Documents without a `source` are skipped rather than listed as broken. A
   * name in the catalogue is a promise the document can be read, and offering
   * one that will refuse on load wastes a round to reach the same place.
   */
  async listKnowledge(): Promise<Array<Omit<KnowledgeDoc, 'body'>>> {
    if (this.knowledgeDb) {
      try {
        await this.ensureDerivedIndexes();
        return this.knowledgeDb
          .prepare(
            `SELECT name, provenance_source, last_changed
             FROM knowledge_documents
             WHERE index_status = 'ready'
             ORDER BY name ASC`,
          )
          .all()
          .map((row) => ({
            name: stringColumn(row, 'name'),
            source: stringColumn(row, 'provenance_source'),
            lastChanged: stringColumn(row, 'last_changed'),
          }));
      } catch {
        // A stale catalogue is not allowed to stop a browser task. The Markdown
        // path remains the human-editable source of truth and safe fallback.
      }
    }
    return this.listKnowledgeFromFiles();
  }

  private async listKnowledgeFromFiles(): Promise<Array<Omit<KnowledgeDoc, 'body'>>> {
    const dir = join(this.baseDir, 'knowledge');
    let files: string[];
    try {
      files = await readdir(dir);
    } catch {
      return [];
    }

    const docs: Array<Omit<KnowledgeDoc, 'body'>> = [];
    for (const file of files) {
      if (!file.endsWith('.md')) continue;
      const doc = await this.readKnowledge(file.slice(0, -3));
      if (doc) {
        const { body, ...meta } = doc;
        docs.push(meta);
      }
    }
    return docs.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Read one knowledge document by name.
   *
   * Returns undefined when the file is missing, unreadable, or has no `source`
   * frontmatter. All three are the same thing to the caller: this document
   * cannot be relied on, so the invocation does not start.
   */
  async readKnowledge(name: string): Promise<KnowledgeDoc | undefined> {
    if (this.knowledgeDb) {
      try {
        await this.ensureDerivedIndexes();
      } catch {
        // The source file remains readable even while its derived index is not.
      }
    }
    const filePath = join(this.baseDir, 'knowledge', `${name}.md`);
    try {
      const [content, stats] = await Promise.all([readFile(filePath, 'utf8'), stat(filePath)]);
      return parseKnowledgeDocument(name, content, stats.mtime.toISOString().slice(0, 10));
    } catch {
      return undefined;
    }
  }

  /**
   * The local input corpus for a future sparse/dense retriever. This is not a
   * prompt-facing API: it returns `indexText`, whose deterministic prefix is
   * retrieval context rather than source material for the model to quote.
   */
  async listKnowledgeRetrievalChunks(): Promise<KnowledgeRetrievalChunk[]> {
    if (!this.knowledgeDb) return [];
    await this.ensureDerivedIndexes();
    return this.knowledgeDb
      .prepare(
        `SELECT c.id, c.ordinal, c.heading_path, c.index_text, c.content_hash, c.index_hash, c.token_count,
                d.name, d.provenance_source, d.last_changed
         FROM knowledge_chunks c JOIN knowledge_documents d ON d.id = c.document_id
         WHERE d.index_status = 'ready' AND c.chunker_version = ?
         ORDER BY d.id ASC, c.ordinal ASC`,
      )
      .all(KNOWLEDGE_CHUNK_VERSION)
      .map((row) => ({
        id: stringColumn(row, 'id'),
        name: stringColumn(row, 'name'),
        source: stringColumn(row, 'provenance_source'),
        lastChanged: stringColumn(row, 'last_changed'),
        ordinal: numberColumn(row, 'ordinal'),
        headingPath: headingPathColumn(row),
        indexText: stringColumn(row, 'index_text'),
        contentHash: stringColumn(row, 'content_hash'),
        indexHash: stringColumn(row, 'index_hash'),
        tokenCount: numberColumn(row, 'token_count'),
      }));
  }

  /**
   * Turn selected chunk IDs into evidence that is safe to render to the model.
   * Callers cannot receive `indexText` through this path, and requested order
   * is preserved so a future ranker remains responsible for ranking.
   */
  async readKnowledgeEvidence(chunkIds: readonly string[]): Promise<KnowledgeEvidenceChunk[]> {
    if (!this.knowledgeDb) return [];
    const requested = [...new Set(chunkIds.filter((id) => id.trim().length > 0))];
    if (requested.length === 0) return [];
    await this.ensureDerivedIndexes();
    const placeholders = requested.map(() => '?').join(', ');
    const rows = this.knowledgeDb
      .prepare(
        `SELECT c.id, c.ordinal, c.heading_path, c.body, c.content_hash, c.token_count,
                d.name, d.provenance_source, d.last_changed
         FROM knowledge_chunks c JOIN knowledge_documents d ON d.id = c.document_id
         WHERE d.index_status = 'ready' AND c.chunker_version = ? AND c.id IN (${placeholders})`,
      )
      .all(KNOWLEDGE_CHUNK_VERSION, ...requested)
      .map((row) => ({
        id: stringColumn(row, 'id'),
        name: stringColumn(row, 'name'),
        source: stringColumn(row, 'provenance_source'),
        lastChanged: stringColumn(row, 'last_changed'),
        ordinal: numberColumn(row, 'ordinal'),
        headingPath: headingPathColumn(row),
        body: stringColumn(row, 'body'),
        contentHash: stringColumn(row, 'content_hash'),
        tokenCount: numberColumn(row, 'token_count'),
      }));
    const byId = new Map(rows.map((row) => [row.id, row]));
    return requested.flatMap((id) => {
      const row = byId.get(id);
      return row ? [row] : [];
    });
  }

  /**
   * Synchronize human-editable Markdown into metadata and structural chunks.
   * The Markdown source remains authoritative; SQLite rows are rebuilt from it
   * whenever their versioned contract or integrity check no longer matches.
   */
  async syncKnowledge(): Promise<KnowledgeSyncResult> {
    if (!this.knowledgeDb) {
      const documents = await this.listKnowledgeFromFiles();
      return { documents: documents.length, chunks: 0, changedSources: 0, deletedSources: 0, generation: 0 };
    }

    const sources = await this.readKnowledgeSources();
    const existing = new Map(
      this.knowledgeDb
        .prepare(
          `SELECT id, relative_path, provenance_source, last_changed, content_hash, index_status, index_error
           FROM knowledge_documents`,
        )
        .all()
        .map((row) => [stringColumn(row, 'relative_path'), row]),
    );
    const seen = new Set(sources.map((source) => source.relativePath));
    const deleted = [...existing.keys()].filter((path) => !seen.has(path));
    const changed = sources.filter((source) => {
      const prior = existing.get(source.relativePath);
      return (
        !prior ||
        stringColumn(prior, 'content_hash') !== source.contentHash ||
        stringColumn(prior, 'index_status') !== source.status ||
        nullableStringColumn(prior, 'provenance_source') !== source.source ||
        stringColumn(prior, 'last_changed') !== source.lastChanged ||
        nullableStringColumn(prior, 'index_error') !== source.error
      );
    });

    const state = this.knowledgeDb
      .prepare(`SELECT generation FROM retrieval_index_state WHERE component = ?`)
      .get(KNOWLEDGE_SOURCE_COMPONENT);
    const currentGeneration = state ? numberColumn(state, 'generation') : 0;
    if (changed.length === 0 && deleted.length === 0) {
      return this.syncResult(currentGeneration, 0, 0);
    }

    const generation = currentGeneration + 1;
    this.transaction(() => {
      for (const source of changed) this.writeKnowledgeSource(source, generation);
      for (const relativePath of deleted) {
        this.knowledgeDb!.prepare('DELETE FROM knowledge_documents WHERE relative_path = ?').run(relativePath);
      }
      this.writeIndexState(
        KNOWLEDGE_SOURCE_COMPONENT,
        KNOWLEDGE_SOURCE_VERSION,
        KNOWLEDGE_SOURCE_CONFIG_HASH,
        knowledgeInputDigest(sources),
        generation,
      );
    });
    return this.syncResult(generation, changed.length, deleted.length);
  }

  /**
   * Make the Markdown-derived chunk index safe to query.  The source files are
   * synchronized first; then a versioned manifest and the rows themselves are
   * checked together. A matching manifest is not trusted by itself: a partial
   * SQLite write or manual damage is rebuilt deterministically from Markdown.
   */
  async ensureDerivedIndexes(): Promise<DerivedIndexResult> {
    if (!this.knowledgeDb) {
      const documents = await this.listKnowledgeFromFiles();
      return {
        component: KNOWLEDGE_CHUNK_COMPONENT,
        generation: 0,
        sourceDigest: hash('no-sqlite'),
        documents: documents.length,
        chunks: 0,
        rebuilt: false,
      };
    }

    await this.syncKnowledge();
    const sources = await this.readKnowledgeSources();
    const sourceDigest = this.knowledgeSourceDigest();
    const state = this.knowledgeDb
      .prepare(
        `SELECT format_version, config_hash, source_digest, generation, status
         FROM retrieval_index_state WHERE component = ?`,
      )
      .get(KNOWLEDGE_CHUNK_COMPONENT);
    const intact = this.knowledgeChunksIntact(sources);
    const matches =
      state !== undefined &&
      stringColumn(state, 'format_version') === KNOWLEDGE_CHUNK_VERSION &&
      stringColumn(state, 'config_hash') === KNOWLEDGE_CHUNK_CONFIG_HASH &&
      stringColumn(state, 'source_digest') === sourceDigest &&
      stringColumn(state, 'status') === 'ready';
    const currentGeneration = state ? numberColumn(state, 'generation') : 0;

    if (matches && intact) {
      return this.derivedIndexResult(currentGeneration, sourceDigest, false);
    }

    const generation = currentGeneration + 1;
    this.transaction(() => {
      if (!intact) this.rebuildKnowledgeChunks(sources);
      this.writeIndexState(
        KNOWLEDGE_CHUNK_COMPONENT,
        KNOWLEDGE_CHUNK_VERSION,
        KNOWLEDGE_CHUNK_CONFIG_HASH,
        sourceDigest,
        generation,
      );
    });
    return this.derivedIndexResult(generation, sourceDigest, !intact);
  }

  /** Activate one explicit vector compatibility contract without embedding text. */
  registerEmbeddingModel(model: EmbeddingModel): RegisteredEmbeddingModel {
    if (!this.knowledgeDb) throw new Error('Embedding metadata requires a SQLite knowledge store.');
    if (!Number.isSafeInteger(model.dimensions) || model.dimensions <= 0) {
      throw new Error('Embedding dimensions must be a positive integer.');
    }
    if (!model.provider || !model.model || !model.version) {
      throw new Error('Embedding provider, model, and version are required.');
    }
    const id = hash(`${model.provider}\n${model.model}\n${model.dimensions}\n${model.version}\n${model.normalization}`);
    const configHash = hash(JSON.stringify({
      provider: model.provider,
      model: model.model,
      dimensions: model.dimensions,
      version: model.version,
      normalization: model.normalization,
    }));
    const current = this.knowledgeDb
      .prepare(`SELECT source_digest, generation, config_hash FROM retrieval_index_state WHERE component = ?`)
      .get(EMBEDDING_COMPATIBILITY_COMPONENT);
    const unchanged = current && stringColumn(current, 'config_hash') === configHash;
    this.transaction(() => {
      this.knowledgeDb!.prepare('UPDATE embedding_models SET active = 0 WHERE active = 1 AND id <> ?').run(id);
      this.knowledgeDb!
        .prepare(
          `INSERT INTO embedding_models(
            id, provider, model, dimensions, version, normalization, config_hash, active, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
          ON CONFLICT(id) DO UPDATE SET active = 1`,
        )
        .run(id, model.provider, model.model, model.dimensions, model.version, model.normalization, configHash, new Date().toISOString());
      if (!unchanged) {
        this.writeIndexState(
          EMBEDDING_COMPATIBILITY_COMPONENT,
          EMBEDDING_COMPATIBILITY_VERSION,
          configHash,
          current ? stringColumn(current, 'source_digest') : hash('no-vectors'),
          (current ? numberColumn(current, 'generation') : 0) + 1,
        );
      }
    });
    return { ...model, id };
  }

  /** Store one already-computed vector only when it matches the active contract. */
  storeEmbedding(chunkId: string, model: RegisteredEmbeddingModel, vector: Float32Array): void {
    if (!this.knowledgeDb) throw new Error('Embedding metadata requires a SQLite knowledge store.');
    if (vector.length !== model.dimensions) throw new Error('Embedding vector dimensions do not match its model.');
    const chunk = this.knowledgeDb.prepare('SELECT index_hash FROM knowledge_chunks WHERE id = ?').get(chunkId);
    if (!chunk) throw new Error('Cannot store an embedding for an unknown chunk.');
    const active = this.knowledgeDb.prepare('SELECT active FROM embedding_models WHERE id = ?').get(model.id);
    if (!active || numberColumn(active, 'active') !== 1) throw new Error('Embedding model is not the active compatibility contract.');
    this.knowledgeDb!
      .prepare(
        `INSERT INTO chunk_embeddings(chunk_id, model_id, index_hash, vector, status, index_error, embedded_at)
         VALUES (?, ?, ?, ?, 'ready', NULL, ?)
         ON CONFLICT(chunk_id, model_id) DO UPDATE SET
           index_hash = excluded.index_hash,
           vector = excluded.vector,
           status = 'ready',
           index_error = NULL,
           embedded_at = excluded.embedded_at`,
      )
      .run(
        chunkId,
        model.id,
        stringColumn(chunk, 'index_hash'),
        new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength),
        new Date().toISOString(),
      );
  }

  /** Return a vector only if its chunk content and active model still match. */
  loadCompatibleEmbedding(chunkId: string): Float32Array | undefined {
    if (!this.knowledgeDb) return undefined;
    const row = this.knowledgeDb
      .prepare(
        `SELECT e.vector
         FROM chunk_embeddings e
         JOIN embedding_models m ON m.id = e.model_id AND m.active = 1
         JOIN knowledge_chunks c ON c.id = e.chunk_id AND c.index_hash = e.index_hash
         WHERE e.chunk_id = ? AND e.status = 'ready'`,
      )
      .get(chunkId);
    const vector = row?.vector;
    if (!(vector instanceof Uint8Array) || vector.byteLength % Float32Array.BYTES_PER_ELEMENT !== 0) return undefined;
    return new Float32Array(vector.buffer, vector.byteOffset, vector.byteLength / Float32Array.BYTES_PER_ELEMENT).slice();
  }

  private async readKnowledgeSources(): Promise<IndexedKnowledgeSource[]> {
    const dir = join(this.baseDir, 'knowledge');
    let files: string[];
    try {
      files = (await readdir(dir)).filter((file) => file.endsWith('.md')).sort();
    } catch {
      return [];
    }

    const sources: IndexedKnowledgeSource[] = [];
    for (const file of files) {
      const name = file.slice(0, -3);
      const relativePath = `knowledge/${file}`;
      const id = hash(`knowledge:${relativePath}`);
      try {
        const [content, stats] = await Promise.all([readFile(join(dir, file), 'utf8'), stat(join(dir, file))]);
        const lastChanged = stats.mtime.toISOString().slice(0, 10);
        const parsed = parseKnowledgeDocumentResult(name, content, lastChanged);
        if (!parsed.doc) {
          sources.push({
            id,
            name,
            relativePath,
            source: null,
            lastChanged,
            contentHash: hash(content),
            status: 'error',
            error: parsed.error ?? 'Knowledge document could not be parsed.',
          });
          continue;
        }
        const chunks = chunkKnowledgeDocument(parsed.doc);
        if (chunks.length === 0) {
          sources.push({
            id,
            name,
            relativePath,
            source: parsed.doc.source,
            lastChanged,
            contentHash: hash(content),
            status: 'error',
            error: 'Knowledge document has no retrievable Markdown blocks.',
          });
          continue;
        }
        sources.push({
          id,
          name,
          relativePath,
          source: parsed.doc.source,
          lastChanged,
          contentHash: hash(content),
          status: 'ready',
          error: null,
          chunks,
        });
      } catch (error) {
        sources.push({
          id,
          name,
          relativePath,
          source: null,
          lastChanged: new Date().toISOString().slice(0, 10),
          contentHash: '',
          status: 'error',
          error: error instanceof Error ? error.message : 'Knowledge document could not be read.',
        });
      }
    }
    return sources;
  }

  private writeKnowledgeSource(source: IndexedKnowledgeSource, generation: number): void {
    this.knowledgeDb!
      .prepare(
        `INSERT INTO knowledge_documents(
          id, name, relative_path, provenance_source, last_changed, content_hash,
          index_status, index_error, indexed_generation
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(relative_path) DO UPDATE SET
          name = excluded.name,
          provenance_source = excluded.provenance_source,
          last_changed = excluded.last_changed,
          content_hash = excluded.content_hash,
          index_status = excluded.index_status,
          index_error = excluded.index_error,
          indexed_generation = excluded.indexed_generation`,
      )
      .run(
        source.id,
        source.name,
        source.relativePath,
        source.source,
        source.lastChanged,
        source.contentHash,
        source.status,
        source.error,
        generation,
      );

    // An invalid source must not retain a previous valid chunk. That would make
    // a user-visible Markdown error silently recall old content.
    this.knowledgeDb!.prepare('DELETE FROM knowledge_chunks WHERE document_id = ?').run(source.id);
    if (source.status !== 'ready' || source.chunks === undefined) return;
    this.writeKnowledgeChunks(source);
  }

  private writeKnowledgeChunks(source: IndexedKnowledgeSource): void {
    if (source.status !== 'ready' || source.chunks === undefined) return;
    for (const [ordinal, chunk] of source.chunks.entries()) {
      const headingPath = JSON.stringify(chunk.headingPath);
      this.knowledgeDb!
        .prepare(
          `INSERT INTO knowledge_chunks(
            id, document_id, ordinal, body, index_text, heading_path, context_before, context_after,
            content_hash, index_hash, chunker_version, token_count
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          hash(`${source.id}:${KNOWLEDGE_CHUNK_VERSION}:${ordinal}`),
          source.id,
          ordinal,
          chunk.body,
          chunk.indexText,
          headingPath,
          chunk.contextBefore,
          chunk.contextAfter,
          hash(chunk.body),
          hash(`${headingPath}\n${chunk.contextBefore}\n${chunk.contextAfter}\n${chunk.indexText}`),
          KNOWLEDGE_CHUNK_VERSION,
          chunk.estimatedTokens,
        );
    }
  }

  private knowledgeSourceDigest(): string {
    const rows = this.knowledgeDb!
      .prepare(
        `SELECT id, content_hash FROM knowledge_documents
         WHERE index_status = 'ready' ORDER BY id ASC`,
      )
      .all();
    return hash(rows.map((row) => `${stringColumn(row, 'id')}:${stringColumn(row, 'content_hash')}`).join('\n'));
  }

  private knowledgeChunksIntact(sources: IndexedKnowledgeSource[]): boolean {
    const rows = this.knowledgeDb!
      .prepare(
        `SELECT d.id AS document_id, c.id AS chunk_id, c.ordinal, c.body, c.index_text,
                c.heading_path, c.context_before, c.context_after,
                c.content_hash, c.index_hash, c.chunker_version, c.token_count
         FROM knowledge_documents d
         LEFT JOIN knowledge_chunks c ON c.document_id = d.id
         WHERE d.index_status = 'ready'
         ORDER BY d.id ASC, c.ordinal ASC`,
      )
      .all();
    const expected = sources.flatMap((source) =>
      source.status === 'ready' && source.chunks
        ? source.chunks.map((chunk, ordinal) => ({ source, chunk, ordinal }))
        : [],
    ).sort((a, b) => a.source.id.localeCompare(b.source.id) || a.ordinal - b.ordinal);
    if (rows.length !== expected.length) return false;
    return rows.every((row, index) => {
      const expectation = expected[index];
      const documentId = nullableStringColumn(row, 'document_id');
      const chunkId = nullableStringColumn(row, 'chunk_id');
      const body = nullableStringColumn(row, 'body');
      const indexText = nullableStringColumn(row, 'index_text');
      const headingPath = nullableStringColumn(row, 'heading_path');
      const contextBefore = nullableStringColumn(row, 'context_before');
      const contextAfter = nullableStringColumn(row, 'context_after');
      const contentHash = nullableStringColumn(row, 'content_hash');
      const indexHash = nullableStringColumn(row, 'index_hash');
      const chunkerVersion = nullableStringColumn(row, 'chunker_version');
      if (
        !documentId || !chunkId || body === null || indexText === null || headingPath === null ||
        contextBefore === null || contextAfter === null || contentHash === null || indexHash === null ||
        chunkerVersion === null
      ) {
        return false;
      }
      const expectedHeadingPath = JSON.stringify(expectation.chunk.headingPath);
      return (
        documentId === expectation.source.id &&
        chunkId === hash(`${documentId}:${KNOWLEDGE_CHUNK_VERSION}:${expectation.ordinal}`) &&
        numberColumn(row, 'ordinal') === expectation.ordinal &&
        body === expectation.chunk.body &&
        indexText === expectation.chunk.indexText &&
        headingPath === expectedHeadingPath &&
        contextBefore === expectation.chunk.contextBefore &&
        contextAfter === expectation.chunk.contextAfter &&
        contentHash === hash(expectation.chunk.body) &&
        indexHash === hash(`${expectedHeadingPath}\n${contextBefore}\n${contextAfter}\n${indexText}`) &&
        chunkerVersion === KNOWLEDGE_CHUNK_VERSION &&
        numberColumn(row, 'token_count') === expectation.chunk.estimatedTokens
      );
    });
  }

  private rebuildKnowledgeChunks(sources: IndexedKnowledgeSource[]): void {
    this.knowledgeDb!.exec('DELETE FROM knowledge_chunks');
    for (const source of sources) {
      this.writeKnowledgeChunks(source);
    }
  }

  private derivedIndexResult(generation: number, sourceDigest: string, rebuilt: boolean): DerivedIndexResult {
    const result = this.syncResult(generation, 0, 0);
    return {
      component: KNOWLEDGE_CHUNK_COMPONENT,
      generation,
      sourceDigest,
      documents: result.documents,
      chunks: result.chunks,
      rebuilt,
    };
  }

  private writeIndexState(
    component: string,
    version: string,
    configHash: string,
    sourceDigest: string,
    generation: number,
  ): void {
    this.knowledgeDb!
      .prepare(
        `INSERT INTO retrieval_index_state(
          component, format_version, config_hash, source_digest, generation, status, index_error, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'ready', NULL, ?)
        ON CONFLICT(component) DO UPDATE SET
          format_version = excluded.format_version,
          config_hash = excluded.config_hash,
          source_digest = excluded.source_digest,
          generation = excluded.generation,
          status = 'ready',
          index_error = NULL,
          updated_at = excluded.updated_at`,
      )
      .run(component, version, configHash, sourceDigest, generation, new Date().toISOString());
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const columns = this.knowledgeDb!.prepare(`PRAGMA table_info(${table})`).all();
    if (columns.some((row) => stringColumn(row, 'name') === column)) return;
    this.knowledgeDb!.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  private syncResult(generation: number, changedSources: number, deletedSources: number): KnowledgeSyncResult {
    const documents = numberColumn(
      this.knowledgeDb!.prepare(`SELECT count(*) AS count FROM knowledge_documents WHERE index_status = 'ready'`).get()!,
      'count',
    );
    const chunks = numberColumn(
      this.knowledgeDb!.prepare('SELECT count(*) AS count FROM knowledge_chunks').get()!,
      'count',
    );
    return { documents, chunks, changedSources, deletedSources, generation };
  }

  private transaction<T>(operation: () => T): T {
    this.knowledgeDb!.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.knowledgeDb!.exec('COMMIT');
      return result;
    } catch (error) {
      this.knowledgeDb!.exec('ROLLBACK');
      throw error;
    }
  }
}

/** Stable identifiers and content fingerprints for derived SQLite rows. */
function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Fingerprint every Markdown source, including invalid files that must stay excluded. */
function knowledgeInputDigest(sources: IndexedKnowledgeSource[]): string {
  return hash(
    sources
      .map((source) => `${source.id}:${source.contentHash}:${source.status}:${source.error ?? ''}`)
      .join('\n'),
  );
}

function stringColumn(row: Record<string, unknown>, name: string): string {
  const value = row[name];
  if (typeof value !== 'string') throw new Error(`SQLite knowledge row is missing ${name}.`);
  return value;
}

function nullableStringColumn(row: Record<string, unknown>, name: string): string | null {
  const value = row[name];
  return typeof value === 'string' ? value : null;
}

function headingPathColumn(row: Record<string, unknown>): string[] {
  const raw = stringColumn(row, 'heading_path');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('SQLite knowledge row has an invalid heading path.');
  }
  if (!Array.isArray(parsed) || !parsed.every((part) => typeof part === 'string' && part.trim().length > 0)) {
    throw new Error('SQLite knowledge row has an invalid heading path.');
  }
  return parsed;
}

function numberColumn(row: Record<string, unknown>, name: string): number {
  const value = row[name];
  const number = typeof value === 'bigint' ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isFinite(number)) {
    throw new Error(`SQLite knowledge row is missing ${name}.`);
  }
  return number;
}

/**
 * Find the `[[name]]` references in a template body.
 *
 * Returns each name once, in first-appearance order, however many times it is
 * written. A document referenced from both the field mappings and the pitfalls
 * is one document.
 *
 * References are matched exactly — no fuzzy filename matching. The name is
 * doing real work here (it decides which rules get loaded), so "close enough"
 * is the wrong behavior: silently loading the consignment rules for a
 * self-operated store is exactly the failure this is meant to prevent.
 *
 * References inside knowledge documents are not resolved. One level is enough
 * for what templates need, and stopping here means no cycle detection.
 */
export function knowledgeRefs(body: string): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  const pattern = /\[\[([^\]\n]+)\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(body)) !== null) {
    const name = match[1].trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

/**
 * Extract frontmatter from a markdown template.
 *
 * Expected format:
 * ```
 * ---
 * name: 上品
 * goal: ...
 * account: ...
 * origin: ...
 * capturedAt: ...
 * ---
 * <body>
 * ```
 *
 * Only `name` and `goal` are required, because only they are read: the rendered
 * rendered template uses both (`render.ts`) and the name is how the template is invoked.
 * `account`, `origin`, and `capturedAt` are provenance — nothing dispatches on
 * them, so a blank one must not be fatal.
 *
 * That distinction is the whole bug this comment exists for. Requiring all five
 * meant a template whose `capturedAt` came out empty parsed as undefined, and
 * undefined is indistinguishable from "no such template": `read` returned
 * nothing, `list` skipped it, and `/ae-sku` answered "there is no template
 * called ae-sku" about a file plainly sitting in the directory. Templates are
 * advertised as hand-editable markdown, so a user deleting a provenance line
 * must degrade that line, not the template.
 *
 * Returns undefined only when the frontmatter block is absent or genuinely
 * unusable — no name, or no goal.
 */
export function parseFrontmatter(content: string): TemplateMeta | undefined {
  const match = /^---\n([\s\S]+?)\n---/.exec(content);
  if (!match) return undefined;

  const block = match[1];
  const lines = block.split('\n');
  const fields: Partial<TemplateMeta> = {};

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim();
    const value = line.slice(colonIdx + 1).trim();
    if (key === 'name') fields.name = value;
    if (key === 'goal') fields.goal = value;
    if (key === 'account') fields.account = value;
    if (key === 'origin') fields.origin = value;
    if (key === 'capturedAt') fields.capturedAt = value;
    if (key === 'capabilities') {
      const ids: string[] = [];
      if (value) ids.push(...capabilityIds(value));
      while (index + 1 < lines.length) {
        const item = /^\s*-\s+(.+?)\s*$/.exec(lines[index + 1]!);
        if (!item) break;
        ids.push(...capabilityIds(item[1]!));
        index++;
      }
      if (ids.length > 0) fields.capabilities = [...new Set(ids)];
    }
  }

  // Only the two fields that are actually read are required.
  if (!fields.name || !fields.goal) {
    return undefined;
  }

  return fields as TemplateMeta;
}

function capabilityIds(value: string): string[] {
  return value.replace(/^\[|\]$/g, '').split(',').map((id) => id.trim()).filter(Boolean);
}
