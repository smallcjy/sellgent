import { readFile, readdir, writeFile, mkdir, stat } from 'node:fs/promises';
import { join, basename } from 'node:path';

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
  constructor(private readonly baseDir: string) {}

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
    const filePath = join(this.baseDir, 'knowledge', `${name}.md`);
    try {
      const [content, stats] = await Promise.all([readFile(filePath, 'utf8'), stat(filePath)]);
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

      return {
        name,
        source,
        lastChanged: stats.mtime.toISOString().slice(0, 10),
        body: content.slice(match[0].length).trim(),
      };
    } catch {
      return undefined;
    }
  }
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
