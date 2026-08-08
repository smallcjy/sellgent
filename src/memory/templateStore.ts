import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { readFile, readdir, writeFile, mkdir, stat } from 'node:fs/promises';
import { join, basename, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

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
 * A knowledge document attached to a template by a `[[name]]` reference.
 *
 * Domain knowledge — pricing rules, category conventions, whatever the user
 * decides by — as opposed to the template's own content, which is where things
 * are and how data maps onto fields. It lives in `memory/knowledge/`, one flat
 * directory shared across accounts: pricing rules do not belong to a Chrome
 * profile. Which documents apply is decided by the template that references
 * them, so two rule sets are two documents, not one document with a condition
 * in it.
 *
 * `source` is the only frontmatter field, and it is required: where this came
 * from is the one thing a machine cannot supply.
 *
 * `lastChanged` is the file mtime, deliberately not a hand-typed date. A date
 * the user has to remember to bump is a date that eventually lies, and a lying
 * freshness signal is worse than none — the model would weigh it. mtime cannot
 * be forgotten.
 */
export interface KnowledgeDoc {
  /** Document name, matching the `[[name]]` reference and the filename. */
  name: string;
  /** Where this knowledge came from. Required — hand-written, by definition. */
  source: string;
  /** File mtime as YYYY-MM-DD. Not from frontmatter. */
  lastChanged: string;
  /** The document body, frontmatter stripped. */
  body: string;
}

/** Outcome of a deterministic Markdown → SQLite knowledge synchronization. */
export interface KnowledgeSyncResult {
  documents: number;
  chunks: number;
  changedSources: number;
  deletedSources: number;
  generation: number;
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
  body?: string;
}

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
        content_hash TEXT NOT NULL,
        chunker_version TEXT NOT NULL,
        token_count INTEGER NOT NULL,
        UNIQUE(document_id, chunker_version, ordinal)
      );

      CREATE TABLE IF NOT EXISTS knowledge_index_state (
        component TEXT PRIMARY KEY,
        version TEXT NOT NULL,
        generation INTEGER NOT NULL,
        config_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        index_error TEXT,
        updated_at TEXT NOT NULL
      );
    `);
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
        await this.syncKnowledge();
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
        await this.syncKnowledge();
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
   * Synchronize human-editable Markdown into metadata and bootstrap chunks.
   * A bootstrap chunk is deliberately one whole document: semantic chunking is
   * R2 work, while this change proves updates and deletion are exact.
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
      .prepare(`SELECT generation FROM knowledge_index_state WHERE component = 'knowledge-bootstrap'`)
      .get();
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
      this.knowledgeDb!
        .prepare(
          `INSERT INTO knowledge_index_state(component, version, generation, config_hash, status, index_error, updated_at)
           VALUES ('knowledge-bootstrap', 'bootstrap-whole-v1', ?, ?, 'ready', NULL, ?)
           ON CONFLICT(component) DO UPDATE SET
             version = excluded.version,
             generation = excluded.generation,
             config_hash = excluded.config_hash,
             status = excluded.status,
             index_error = NULL,
             updated_at = excluded.updated_at`,
        )
        .run(generation, hash('bootstrap-whole-v1'), new Date().toISOString());
    });
    return this.syncResult(generation, changed.length, deleted.length);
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
        const doc = parseKnowledgeDocument(name, content, lastChanged);
        if (!doc) {
          sources.push({
            id,
            name,
            relativePath,
            source: null,
            lastChanged,
            contentHash: hash(content),
            status: 'error',
            error: 'Knowledge frontmatter must contain source.',
          });
          continue;
        }
        sources.push({
          id,
          name,
          relativePath,
          source: doc.source,
          lastChanged,
          contentHash: hash(content),
          status: 'ready',
          error: null,
          body: doc.body,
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
    if (source.status !== 'ready' || source.body === undefined) return;

    const chunkerVersion = 'bootstrap-whole-v1';
    this.knowledgeDb!
      .prepare(
        `INSERT INTO knowledge_chunks(
          id, document_id, ordinal, body, index_text, content_hash, chunker_version, token_count
        ) VALUES (?, ?, 0, ?, ?, ?, ?, ?)`,
      )
      .run(
        hash(`${source.id}:${chunkerVersion}:0`),
        source.id,
        source.body,
        source.body,
        hash(source.body),
        chunkerVersion,
        Math.ceil(source.body.length / 4),
      );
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

/** Parse the only knowledge frontmatter field the runtime depends on. */
function parseKnowledgeDocument(name: string, content: string, lastChanged: string): KnowledgeDoc | undefined {
  const match = /^---\n([\s\S]+?)\n---/.exec(content);
  if (!match) return undefined;

  let source = '';
  for (const line of match[1].split('\n')) {
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    if (line.slice(0, colonIdx).trim() === 'source') {
      source = line.slice(colonIdx + 1).trim();
    }
  }
  if (!source) return undefined;
  return { name, source, lastChanged, body: content.slice(match[0].length).trim() };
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
 * prompt uses both (`inject.ts`) and the name is how the template is invoked.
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
