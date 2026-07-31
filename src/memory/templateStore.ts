import { readFile, readdir, writeFile, mkdir } from 'node:fs/promises';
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
  /** Which account (Chrome profile name). */
  account: string;
  /** Which site's origin. */
  origin: string;
  /** When this was captured (ISO 8601). */
  capturedAt: string;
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
   * List all templates for an account.
   *
   * Returns metadata only (parsed from frontmatter). To get the full content,
   * call `read()` with the template name.
   */
  async list(account: string): Promise<TemplateMeta[]> {
    const accountDir = join(this.baseDir, 'templates', account);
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
    const filePath = join(this.baseDir, 'templates', account, `${name}.md`);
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
    const accountDir = join(this.baseDir, 'templates', account);
    await mkdir(accountDir, { recursive: true });
    const filePath = join(accountDir, `${name}.md`);
    await writeFile(filePath, content, 'utf8');
  }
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
 * Returns undefined if frontmatter is missing or malformed.
 */
function parseFrontmatter(content: string): TemplateMeta | undefined {
  const match = /^---\n([\s\S]+?)\n---/.exec(content);
  if (!match) return undefined;

  const block = match[1];
  const lines = block.split('\n');
  const fields: Partial<TemplateMeta> = {};

  for (const line of lines) {
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim();
    const value = line.slice(colonIdx + 1).trim();
    if (key === 'name') fields.name = value;
    if (key === 'goal') fields.goal = value;
    if (key === 'account') fields.account = value;
    if (key === 'origin') fields.origin = value;
    if (key === 'capturedAt') fields.capturedAt = value;
  }

  // All five fields are required
  if (
    !fields.name ||
    !fields.goal ||
    !fields.account ||
    !fields.origin ||
    !fields.capturedAt
  ) {
    return undefined;
  }

  return fields as TemplateMeta;
}
