import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { MemoryEntry, MemoryStore, NewMemoryEntry } from './memoryStore.js';
import { isValidMemoryEntry, normalizeMemoryText, shouldRecallMemory } from './storagePolicy.js';

const DEFAULT_RECALL_LIMIT = 8;

/**
 * MemoryStore 的本地 JSONL 实现：一行一条记录，读取时跳过损坏行，不维护可能漂移的旁路索引。
 * 普通写入 append-only；forget 必须重写文件，因为 tombstone 仍会把用户要求删除的正文留在盘上。
 * 与项目其他本地存储一致，假定单进程访问，不做文件锁。
 */
export class JsonlMemoryStore implements MemoryStore {
  constructor(private readonly filePath: string) {}

  /**
   * 保存新 Memory，并在同一作用域内折叠近重复项。重复 route 用最新 landmark 替换旧证据；
   * 同一 working_strategy 在第二个账号重复出现时才提升为跨账号 site_knowledge。
   */
  async remember(entry: NewMemoryEntry): Promise<void> {
    const existing = await this.all();

    // 近重复纠正折叠而非追加；route 按 goal 折叠，不能只按相似路径合并不同目标的 landmark。
    const duplicate = existing.find((e) =>
      e.kind === entry.kind &&
      e.origin === entry.origin &&
      e.account === entry.account &&
      (entry.kind === 'route'
        ? normalizeMemoryText(e.route?.goal ?? '') === normalizeMemoryText(entry.route?.goal ?? '')
        : normalizeMemoryText(e.text) === normalizeMemoryText(entry.text)),
    );

    // 重新教授的 route 用最新页面 landmark 替换旧记录，而不是保留更陈旧的证据。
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

    // 同一策略在同 origin 的第二个账号出现时提升为站点知识，避免重复召回；route 依赖账号
    // 可见页面，绝不能做这种跨账号提升。
    const sibling = existing.find(
      (e) =>
        entry.kind === 'working_strategy' &&
        e.kind === 'working_strategy' &&
        e.origin === entry.origin &&
        e.account !== entry.account &&
        normalizeMemoryText(e.text) === normalizeMemoryText(entry.text),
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
        // route 必须按目标检索并校验 landmark，不能从普通页面召回路径绕过过期检查。
        if (e.kind === 'route') return false;
        // site knowledge 对 origin 内账号共享；strategy 仅适用于教授它的账号。
        if (e.kind === 'site_knowledge') return true;
        return account !== undefined && e.account === account;
      })
      .filter((e) => shouldRecallMemory(e))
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
          // route 依赖账号可见内容，因此与 strategy 一样不能跨账号。
          account !== undefined &&
          e.account === account,
      )
      .filter((e) => shouldRecallMemory(e));
  }

  /** 最新优先；损坏行跳过，单行错误不能隐藏其他记录。 */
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
        if (isValidMemoryEntry(parsed)) entries.push(parsed);
      } catch {
        // 跳过未写完的尾行或手工破坏内容。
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

  /** 整体替换文件，供删除和原位更新使用。 */
  private async rewrite(entries: MemoryEntry[]): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const body = entries.map((e) => JSON.stringify(e)).join('\n');
    await writeFile(this.filePath, body ? `${body}\n` : '', 'utf8');
  }
}
