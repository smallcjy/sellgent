import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';
import { dump, load } from 'js-yaml';
import { getBaseDir } from '../env/baseDir.js';
import { validateSkillDefinition } from './schema.js';
import type { SkillDefinition } from './types.js';

const indexFileName = '.verified-index.json';
type VerifiedEntry = { name: string; fileName: string; contentHash: string };
type VerifiedIndex = { version: 1; skills: VerifiedEntry[] };
type TransactionPhase = 'prepared' | 'data-published' | 'index-backup-created' | 'index-published';
type Transaction = {
  version: 1;
  tx: string;
  name: string;
  oldContentHash?: string;
  newContentHash: string;
  hadIndex: boolean;
  previousIndexHash?: string;
  phase: TransactionPhase;
};
type RepositoryOptions = { failpoint?: (phase: TransactionPhase) => void | Promise<void> };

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

function indexContent(index: VerifiedIndex): string {
  return JSON.stringify(index);
}

function transactionName(tx: string): string { return `.txn-${tx}.json`; }
function stagedName(tx: string): string { return `.staged-${tx}.yaml`; }
function previousName(tx: string): string { return `.previous-${tx}.yaml`; }
function indexNextName(tx: string): string { return `.index-next-${tx}.json`; }
function indexPreviousName(tx: string): string { return `.index-previous-${tx}.json`; }

export class SkillRepository {
  private operation: Promise<void> = Promise.resolve();

  constructor(readonly skillsDir = join(getBaseDir(), 'skills'), private readonly options: RepositoryOptions = {}) {}

  async list(): Promise<Array<Pick<SkillDefinition, 'name' | 'goal'>>> {
    return this.exclusive(async () => {
      const index = await this.readIndex();
      const result: Array<Pick<SkillDefinition, 'name' | 'goal'>> = [];
      for (const entry of index.skills) {
        try {
          const definition = await this.loadVerified(entry.name, index);
          result.push({ name: definition.name, goal: definition.goal });
        } catch {
          // An index entry that fails integrity checks is intentionally undiscoverable.
        }
      }
      return result;
    });
  }

  async inspect(name: string): Promise<{ name: string; contentHash: string } | undefined> {
    return this.exclusive(async () => {
      assertSafeSkillName(name);
      const index = await this.readIndex();
      const entry = index.skills.find(item => item.name === name);
      if (!entry) return undefined;
      const content = await readFile(confinedSkillPath(this.skillsDir, name), 'utf-8');
      if (hash(content) !== entry.contentHash) throw new Error('Verified Skill content hash mismatch');
      return { name: entry.name, contentHash: entry.contentHash };
    });
  }

  async load(name: string): Promise<SkillDefinition> {
    return this.exclusive(async () => this.loadVerified(name, await this.readIndex()));
  }

  async save(definition: SkillDefinition, options: { expectedContentHash?: string } = {}): Promise<{ name: string; contentHash: string }> {
    return this.exclusive(async () => {
      const checked = validateSkillDefinition(definition);
      await mkdir(this.skillsDir, { recursive: true });
      const index = await this.readIndex();
      const existing = index.skills.find(item => item.name === checked.name);
      if (existing && options.expectedContentHash !== existing.contentHash) throw new Error('Skill name conflict');
      if (!existing && options.expectedContentHash !== undefined) throw new Error('Skill name conflict');

      const content = dump(checked, { noRefs: true, lineWidth: -1, sortKeys: true });
      const contentHash = hash(content);
      const tx = randomUUID();
      const stagedPath = join(this.skillsDir, stagedName(tx));
      const previousPath = join(this.skillsDir, previousName(tx));
      const nextIndexPath = join(this.skillsDir, indexNextName(tx));
      const previousIndexPath = join(this.skillsDir, indexPreviousName(tx));
      const transactionPath = join(this.skillsDir, transactionName(tx));
      const updated: VerifiedIndex = {
        version: 1,
        skills: [...index.skills.filter(item => item.name !== checked.name), { name: checked.name, fileName: `${checked.name}.yaml`, contentHash }]
          .sort((a, b) => a.name.localeCompare(b.name)),
      };
      const transaction: Transaction = {
        version: 1,
        tx,
        name: checked.name,
        oldContentHash: existing?.contentHash,
        newContentHash: contentHash,
        hadIndex: await this.indexExists(),
        previousIndexHash: (await this.indexExists()) ? hash(indexContent(index)) : undefined,
        phase: 'prepared',
      };

      await writeFile(stagedPath, content, { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
      const stagedDefinition = validateSkillDefinition(load(await readFile(stagedPath, 'utf-8')));
      if (stagedDefinition.name !== checked.name) throw new Error('Staged Skill validation failed');
      await this.writeTransaction(transactionPath, transaction);
      await this.failpoint('prepared');

      const finalPath = confinedSkillPath(this.skillsDir, checked.name);
      if (existing) await rename(finalPath, previousPath);
      await rename(stagedPath, finalPath);
      transaction.phase = 'data-published';
      await this.writeTransaction(transactionPath, transaction);
      await this.failpoint('data-published');

      await writeFile(nextIndexPath, indexContent(updated), { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
      if (transaction.hadIndex) await rename(join(this.skillsDir, indexFileName), previousIndexPath);
      transaction.phase = 'index-backup-created';
      await this.writeTransaction(transactionPath, transaction);
      await this.failpoint('index-backup-created');

      await rename(nextIndexPath, join(this.skillsDir, indexFileName));
      transaction.phase = 'index-published';
      await this.writeTransaction(transactionPath, transaction);
      await this.failpoint('index-published');

      await this.loadVerified(checked.name, await this.readIndexRaw());
      await this.cleanupTransaction(tx);
      return { name: checked.name, contentHash };
    });
  }

  private async exclusive<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.operation;
    let release!: () => void;
    this.operation = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try {
      await this.recover();
      return await work();
    } finally {
      release();
    }
  }

  private async failpoint(phase: TransactionPhase): Promise<void> {
    await this.options.failpoint?.(phase);
  }

  private async writeTransaction(path: string, transaction: Transaction): Promise<void> {
    await writeFile(path, JSON.stringify(transaction), { encoding: 'utf-8', flag: 'w', mode: 0o600 });
  }

  private async recover(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.skillsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const journals = names.filter(name => /^\.txn-[0-9a-f-]+\.json$/i.test(name));
    const malformed = names.filter(name => name.startsWith('.txn-') && !/^\.txn-[0-9a-f-]+\.json$/i.test(name));
    if (malformed.length > 0) {
      await Promise.all(malformed.map(name => this.quarantine(name)));
      throw new Error('Skill repository recovery failed: corrupt transaction journal');
    }
    for (const journal of journals) {
      let transaction: Transaction;
      try {
        transaction = this.parseTransaction(await readFile(join(this.skillsDir, journal), 'utf-8'));
      } catch {
        await this.quarantine(journal);
        throw new Error('Skill repository recovery failed: corrupt transaction journal');
      }
      await this.recoverTransaction(transaction);
    }
  }

  private parseTransaction(raw: string): Transaction {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') throw new Error('invalid');
    const tx = value as Partial<Transaction>;
    if (tx.version !== 1 || typeof tx.tx !== 'string' || !/^[0-9a-f-]+$/i.test(tx.tx) || typeof tx.name !== 'string' || typeof tx.newContentHash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(tx.newContentHash) || typeof tx.hadIndex !== 'boolean' || !['prepared', 'data-published', 'index-backup-created', 'index-published'].includes(tx.phase ?? '')) throw new Error('invalid');
    assertSafeSkillName(tx.name);
    if (tx.oldContentHash !== undefined && (typeof tx.oldContentHash !== 'string' || !/^[a-f0-9]{64}$/.test(tx.oldContentHash))) throw new Error('invalid');
    if (tx.previousIndexHash !== undefined && (typeof tx.previousIndexHash !== 'string' || !/^[a-f0-9]{64}$/.test(tx.previousIndexHash))) throw new Error('invalid');
    if (tx.hadIndex !== (tx.previousIndexHash !== undefined)) throw new Error('invalid');
    return tx as Transaction;
  }

  private async recoverTransaction(tx: Transaction): Promise<void> {
    const index = await this.tryReadIndex();
    const committed = index !== undefined && index.skills.some(entry => entry.name === tx.name && entry.contentHash === tx.newContentHash);
    if (committed) {
      await this.loadVerified(tx.name, index);
      await this.cleanupTransaction(tx.tx);
      return;
    }

    const previousIndexPath = join(this.skillsDir, indexPreviousName(tx.tx));
    if (tx.hadIndex && index === undefined) {
      const previous = await this.readValidatedIndexFile(previousIndexPath, tx.previousIndexHash!);
      await this.replaceIndexWith(previousIndexPath);
      if (hash(indexContent(previous)) !== tx.previousIndexHash) throw new Error('Skill repository recovery failed: index backup mismatch');
    } else if (!tx.hadIndex && index === undefined) {
      // No verified index existed before this transaction; absence represents the old empty index.
    } else if (index === undefined) {
      throw new Error('Skill repository recovery failed: verified index unavailable');
    }

    const finalPath = confinedSkillPath(this.skillsDir, tx.name);
    const previousPath = join(this.skillsDir, previousName(tx.tx));
    if (tx.oldContentHash) {
      const previousContent = await this.readMatchingFile(previousPath, tx.oldContentHash);
      if (previousContent !== undefined) {
        await this.moveAsideIfExists(finalPath);
        await rename(previousPath, finalPath);
      } else {
        const finalContent = await this.readMatchingFile(finalPath, tx.oldContentHash);
        if (finalContent === undefined) throw new Error('Skill repository recovery failed: previous Skill unavailable');
      }
    } else {
      await unlink(finalPath).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      });
    }
    await this.cleanupTransaction(tx.tx);
  }

  private async replaceIndexWith(previousIndexPath: string): Promise<void> {
    await this.moveAsideIfExists(join(this.skillsDir, indexFileName));
    await rename(previousIndexPath, join(this.skillsDir, indexFileName));
  }

  private async moveAsideIfExists(path: string): Promise<void> {
    await rename(path, `${path}.quarantine-${randomUUID()}`).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
  }

  private async readMatchingFile(path: string, expectedHash: string): Promise<string | undefined> {
    try {
      const content = await readFile(path, 'utf-8');
      return hash(content) === expectedHash ? content : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  private async readValidatedIndexFile(path: string, expectedHash: string): Promise<VerifiedIndex> {
    const content = await readFile(path, 'utf-8');
    if (hash(content) !== expectedHash) throw new Error('Skill repository recovery failed: index backup mismatch');
    return this.parseIndex(content);
  }

  private async cleanupTransaction(tx: string): Promise<void> {
    await Promise.all([transactionName(tx), stagedName(tx), previousName(tx), indexNextName(tx), indexPreviousName(tx)]
      .map(name => unlink(join(this.skillsDir, name)).catch(() => undefined)));
  }

  private async quarantine(name: string): Promise<void> {
    await rename(join(this.skillsDir, name), join(this.skillsDir, `.quarantine-${randomUUID()}-${name.slice(1)}`)).catch(() => undefined);
  }

  private async indexExists(): Promise<boolean> {
    try {
      await readFile(join(this.skillsDir, indexFileName));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  private async loadVerified(name: string, index: VerifiedIndex): Promise<SkillDefinition> {
    assertSafeSkillName(name);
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

  private async readIndex(): Promise<VerifiedIndex> {
    try {
      return this.parseIndex(await readFile(join(this.skillsDir, indexFileName), 'utf-8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, skills: [] };
      throw error;
    }
  }

  private async readIndexRaw(): Promise<VerifiedIndex> {
    return this.readIndex();
  }

  private async tryReadIndex(): Promise<VerifiedIndex | undefined> {
    try {
      return this.parseIndex(await readFile(join(this.skillsDir, indexFileName), 'utf-8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      if (error instanceof SyntaxError || (error instanceof Error && error.message.startsWith('Invalid verified Skill'))) return undefined;
      throw error;
    }
  }

  private parseIndex(content: string): VerifiedIndex {
    let raw: unknown;
    try { raw = JSON.parse(content); } catch { throw new Error('Invalid verified Skill index'); }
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
  }
}
