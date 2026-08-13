import { readFile, readdir, writeFile, mkdir } from 'node:fs/promises';
import { join, basename } from 'node:path';

export interface TemplateMeta {
  name: string;
  goal: string;
  account?: string;
  origin?: string;
  capturedAt?: string;
  capabilities?: string[];
}

export interface Template {
  meta: TemplateMeta;
  content: string;
}

/** Human-editable template files scoped by browser profile. */
export class TemplateStore {
  constructor(private readonly baseDir: string) {}

  /**
   * Keep template paths portable while preserving the existing browser-profile
   * scope. The full-profile hash distinguishes profiles with the same basename.
   */
  private accountDir(account: string): string {
    const name = basename(account) || 'default';
    const safe = name.replace(/[^a-zA-Z0-9._一-龥-]/g, '-');
    let hash = 0;
    for (let index = 0; index < account.length; index++) {
      hash = (hash * 31 + account.charCodeAt(index)) >>> 0;
    }
    return join(this.baseDir, 'templates', `${safe}-${hash.toString(36)}`);
  }

  async list(account: string): Promise<TemplateMeta[]> {
    const accountDir = this.accountDir(account);
    let files: string[];
    try {
      files = await readdir(accountDir);
    } catch {
      return [];
    }

    const templates: TemplateMeta[] = [];
    for (const file of files) {
      if (!file.endsWith('.md')) continue;
      const content = await readFile(join(accountDir, file), 'utf8');
      const meta = parseFrontmatter(content);
      if (meta) templates.push(meta);
    }
    return templates;
  }

  async read(account: string, name: string): Promise<Template | undefined> {
    try {
      const content = await readFile(join(this.accountDir(account), `${name}.md`), 'utf8');
      const meta = parseFrontmatter(content);
      return meta ? { meta, content } : undefined;
    } catch {
      return undefined;
    }
  }

  async write(account: string, name: string, content: string): Promise<void> {
    const accountDir = this.accountDir(account);
    await mkdir(accountDir, { recursive: true });
    await writeFile(join(accountDir, `${name}.md`), content, 'utf8');
  }
}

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

/** Name and goal are behavioral fields; provenance remains optional metadata. */
export function parseFrontmatter(content: string): TemplateMeta | undefined {
  const match = /^---\n([\s\S]+?)\n---/.exec(content);
  if (!match) return undefined;

  const lines = match[1].split('\n');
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
  return fields.name && fields.goal ? fields as TemplateMeta : undefined;
}

function capabilityIds(value: string): string[] {
  return value.replace(/^\[|\]$/g, '').split(',').map((id) => id.trim()).filter(Boolean);
}
