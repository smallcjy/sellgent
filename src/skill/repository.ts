import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';
import { dump, load } from 'js-yaml';
import { getBaseDir } from '../env/baseDir.js';
import { validateSkillDefinition } from './schema.js';
import type { SkillDefinition } from './types.js';

const indexFileName = '.verified-index.json';
type VerifiedEntry = { name: string; fileName: string; contentHash: string };
type VerifiedIndex = { version: 1; skills: VerifiedEntry[] };

export function assertSafeSkillName(name: string): void {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name)) {
    throw new Error('Invalid Skill name');
  }
}

export function confinedSkillPath(skillsDir: string, name: string): string {
  assertSafeSkillName(name);
  const root = resolve(skillsDir);
  const target = resolve(root, `${name}.yaml`);
  if (!target.startsWith(`${root}${sep}`) || basename(target) !== `${name}.yaml`) throw new Error('Skill path escapes repository');
  return target;
}

function hash(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

export class SkillRepository {
  constructor(readonly skillsDir = join(getBaseDir(), 'skills')) {}

  async list(): Promise<Array<Pick<SkillDefinition, 'name' | 'goal'>>> {
    const index = await this.readIndex();
    const result: Array<Pick<SkillDefinition, 'name' | 'goal'>> = [];
    for (const entry of index.skills) {
      try {
        const definition = await this.load(entry.name);
        result.push({ name: definition.name, goal: definition.goal });
      } catch {
        // An index entry that fails integrity checks is intentionally undiscoverable.
      }
    }
    return result;
  }

  async inspect(name: string): Promise<{ name: string; contentHash: string } | undefined> {
    assertSafeSkillName(name);
    const index = await this.readIndex();
    const entry = index.skills.find(item => item.name === name);
    if (!entry) return undefined;
    const content = await readFile(confinedSkillPath(this.skillsDir, name), 'utf-8');
    if (hash(content) !== entry.contentHash) throw new Error('Verified Skill content hash mismatch');
    return { name: entry.name, contentHash: entry.contentHash };
  }

  async load(name: string): Promise<SkillDefinition> {
    assertSafeSkillName(name);
    const index = await this.readIndex();
    const entry = index.skills.find(item => item.name === name);
    if (!entry) {
      const error = new Error(`Skill not found: ${name}`) as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    }
    if (entry.fileName !== `${name}.yaml`) throw new Error('Invalid verified Skill index entry');
    const content = await readFile(confinedSkillPath(this.skillsDir, name), 'utf-8');
    if (hash(content) !== entry.contentHash) throw new Error('Verified Skill content hash mismatch');
    const definition = validateSkillDefinition(load(content));
    if (definition.name !== name) throw new Error('Skill name mismatch');
    return definition;
  }

  async save(definition: SkillDefinition, options: { expectedContentHash?: string } = {}): Promise<{ name: string; contentHash: string }> {
    const checked = validateSkillDefinition(definition);
    await mkdir(this.skillsDir, { recursive: true });
    const index = await this.readIndex();
    const existing = index.skills.find(item => item.name === checked.name);
    if (existing && options.expectedContentHash !== existing.contentHash) throw new Error('Skill name conflict');
    if (!existing && options.expectedContentHash !== undefined) throw new Error('Skill name conflict');

    const content = dump(checked, { noRefs: true, lineWidth: -1, sortKeys: true });
    const contentHash = hash(content);
    const finalPath = confinedSkillPath(this.skillsDir, checked.name);
    const tx = randomUUID();
    const stagedPath = join(this.skillsDir, `.staged-${tx}.yaml`);
    const nextIndexPath = join(this.skillsDir, `.index-next-${tx}.json`);
    try {
      await writeFile(stagedPath, content, { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
      const stagedDefinition = validateSkillDefinition(load(await readFile(stagedPath, 'utf-8')));
      if (stagedDefinition.name !== checked.name) throw new Error('Staged Skill validation failed');
      await rename(stagedPath, finalPath);
      const updated: VerifiedIndex = { version: 1, skills: [...index.skills.filter(item => item.name !== checked.name), { name: checked.name, fileName: `${checked.name}.yaml`, contentHash }].sort((a, b) => a.name.localeCompare(b.name)) };
      await writeFile(nextIndexPath, JSON.stringify(updated), { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
      await rename(nextIndexPath, join(this.skillsDir, indexFileName));
      await this.load(checked.name);
      return { name: checked.name, contentHash };
    } finally {
      await Promise.all([unlink(stagedPath).catch(() => undefined), unlink(nextIndexPath).catch(() => undefined)]);
    }
  }

  private async readIndex(): Promise<VerifiedIndex> {
    try {
      const raw: unknown = JSON.parse(await readFile(join(this.skillsDir, indexFileName), 'utf-8'));
      if (!raw || typeof raw !== 'object' || (raw as { version?: unknown }).version !== 1 || !Array.isArray((raw as { skills?: unknown }).skills)) {
        throw new Error('Invalid verified Skill index');
      }
      const skills = (raw as { skills: unknown[] }).skills.map(item => {
        if (!item || typeof item !== 'object') throw new Error('Invalid verified Skill index entry');
        const entry = item as Partial<VerifiedEntry>;
        if (typeof entry.name !== 'string' || typeof entry.fileName !== 'string' || typeof entry.contentHash !== 'string') throw new Error('Invalid verified Skill index entry');
        assertSafeSkillName(entry.name);
        if (entry.fileName !== `${entry.name}.yaml` || !/^[a-f0-9]{64}$/.test(entry.contentHash)) throw new Error('Invalid verified Skill index entry');
        return { name: entry.name, fileName: entry.fileName, contentHash: entry.contentHash };
      });
      if (new Set(skills.map(entry => entry.name)).size !== skills.length) throw new Error('Duplicate verified Skill index entry');
      return { version: 1, skills };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, skills: [] };
      throw error;
    }
  }
}
