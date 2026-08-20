import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readdir, readFile, rename, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type {
  SessionHandle,
  SessionMeta,
  SessionStore,
} from './sessionStore.js';
import { dropTrailingIncompleteTurn } from './historyRepair.js';
import { splitTurns } from './tokenEstimate.js';

/** 派生展示名允许保留的最大字符数。 */
const DERIVED_NAME_MAX_CHARS = 60;

/**
 * 以单消息单行的 JSONL 文件保存具名会话，每个会话拥有独立文件。
 *
 * 会话文件是唯一事实源，列表元信息按需扫描派生，避免中央索引与 transcript 漂移。
 * 读取跳过 metadata、坏行和半写入尾行，再丢弃协议不完整的末尾回合；恢复不会改写原文件。
 * 首次访问可将旧单文件原子迁移为会话文件。实现假设单进程串行使用，不提供文件锁。
 */
export class JsonlSessionStore implements SessionStore {
  /** `append`/`load` 所属的会话；空值保留旧单文件调用语义。 */
  private activeId: string | null = null;
  private migrated = false;

  constructor(private readonly filePath: string) {}

  private get dir(): string {
    return dirname(this.filePath);
  }

  private sessionFile(id: string): string {
    return join(this.dir, `${id}.jsonl`);
  }

  /** 活跃会话路径；迁移或显式创建前回退到构造时的旧单文件路径。 */
  private get activeFile(): string {
    return this.activeId ? this.sessionFile(this.activeId) : this.filePath;
  }

  /** 生成不携带排序或时间语义的会话 id。 */
  private newId(): string {
    return randomUUID();
  }

  /**
   * 首次访问时把非空旧单文件原子迁移为会话文件。
   * 内存标记避免同一实例重复探测，旧路径消失则保证跨进程重复执行仍为无操作。
   */
  private async migrateIfNeeded(): Promise<void> {
    if (this.migrated) return;
    this.migrated = true;
    let exists: boolean;
    try {
      const s = await stat(this.filePath);
      exists = s.isFile() && s.size > 0;
    } catch {
      exists = false;
    }
    if (!exists) return;
    const id = this.newId();
    await mkdir(this.dir, { recursive: true });
    await rename(this.filePath, this.sessionFile(id));
    this.activeId = id;
  }

  async exists(): Promise<boolean> {
    await this.migrateIfNeeded();
    try {
      const s = await stat(this.activeFile);
      return s.isFile() && s.size > 0;
    } catch {
      return false;
    }
  }

  /**
   * 向活跃文件追加完整 JSON 行。未建立活跃 id 时沿用旧单文件路径，不会隐式创建 uuid 会话。
   */
  async append(messages: ChatCompletionMessageParam[]): Promise<void> {
    await this.migrateIfNeeded();
    if (messages.length === 0) return;
    await mkdir(this.dir, { recursive: true });
    const lines = messages.map((m) => JSON.stringify(m)).join('\n') + '\n';
    await appendFile(this.activeFile, lines, 'utf-8');
  }

  async appendRun(
    sessionId: string,
    runId: string,
    messages: ChatCompletionMessageParam[],
  ): Promise<void> {
    await this.migrateIfNeeded();
    if (messages.length === 0) return;
    await mkdir(this.dir, { recursive: true });
    const envelope = {
      __meta: 'run_transcript',
      runId,
      messages,
    };
    await appendFile(this.sessionFile(sessionId), JSON.stringify(envelope) + '\n', 'utf-8');
  }

  async load(): Promise<ChatCompletionMessageParam[] | null> {
    await this.migrateIfNeeded();
    return this.parseHistoryFile(this.activeFile);
  }

  /**
   * 尝试以时间戳重命名活跃文件，并始终清除当前活跃 id。
   * 文件缺失或重命名失败被视为可忽略的归档失败，不阻止调用方开始新会话。
   */
  async archive(): Promise<void> {
    await this.migrateIfNeeded();
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const path = this.activeFile;
      const archived = path.replace(/\.jsonl$/i, `.${stamp}.jsonl`);
      const target = archived === path ? `${path}.${stamp}` : archived;
      await rename(path, target);
    } catch {
    } finally {
      this.activeId = null;
    }
  }

  /**
   * 扫描目录派生列表：目录不可读时返回空列表，单文件访问失败时跳过该条目。
   * 可读但没有可解析消息的文件仍保留文件级元信息，回合数降级为 0。
   */
  async list(): Promise<SessionMeta[]> {
    await this.migrateIfNeeded();
    let files: string[];
    try {
      files = (await readdir(this.dir)).filter(
        (f) => f.endsWith('.jsonl') && f !== 'last.jsonl',
      );
    } catch {
      return [];
    }
    const metas: SessionMeta[] = [];
    for (const f of files) {
      try {
        const id = f.replace(/\.jsonl$/, '');
        const path = join(this.dir, f);
        const st = await stat(path);
        const msgs = await this.parseHistoryFile(path);
        const explicitName = await this.readSessionName(path);
        metas.push({
          id,
          name: explicitName ?? deriveName(msgs),
          turnCount: msgs ? splitTurns(msgs).length : 0,
          lastActiveAt: st.mtime.toISOString(),
        });
      } catch {
      }
    }
    return metas.sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt));
  }

  /**
   * 加载指定历史并在成功后切换活跃会话，使后续增量继续写入同一文件。
   * 读取失败不改变原活跃会话。
   */
  async loadById(
    id: string,
    excludeRunId?: string,
  ): Promise<ChatCompletionMessageParam[] | null> {
    const path = this.sessionFile(id);
    try {
      const file = await stat(path);
      if (!file.isFile()) {
        if (!excludeRunId) return null;
        this.activeId = id;
        return [];
      }
    } catch {
      if (!excludeRunId) return null;
      this.activeId = id;
      return [];
    }
    const msgs = await this.parseHistoryFile(path, excludeRunId);
    this.activeId = id;
    return msgs ?? [];
  }

  /**
   * 先完成旧文件迁移，再切换到新 id；未命名会话延迟到首次 append 才创建文件，
   * 具名会话则立即写入一条不参与模型历史的 metadata。
   */
  async create(name?: string): Promise<SessionHandle> {
    await this.migrateIfNeeded();
    const id = this.newId();
    this.activeId = id;
    if (name) {
      await mkdir(this.dir, { recursive: true });
      const metadata = { __meta: 'session_name', name };
      await appendFile(this.sessionFile(id), JSON.stringify(metadata) + '\n', 'utf-8');
    }
    return { id };
  }

  /** 读取不会进入模型历史的显式名称 metadata；缺失或损坏时交由调用方派生名称。 */
  private async readSessionName(path: string): Promise<string | null> {
    let raw: string;
    try {
      raw = await readFile(path, 'utf-8');
    } catch {
      return null;
    }
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      try {
        const parsed = JSON.parse(trimmed) as { __meta?: string; name?: string };
        if (parsed && typeof parsed === 'object' && parsed.__meta === 'session_name') {
          return typeof parsed.name === 'string' ? parsed.name : null;
        }
      } catch {
      }
    }
    return null;
  }

  /**
   * 逐行容错读取消息，并在内存中移除末尾协议不完整的回合。
   * metadata、坏行和半写入尾行不会进入 Session；缺失或没有完整用户回合时返回 `null`。
   */
  private async parseHistoryFile(
    path: string,
    excludeRunId?: string,
  ): Promise<ChatCompletionMessageParam[] | null> {
    let raw: string;
    try {
      raw = await readFile(path, 'utf-8');
    } catch {
      return null;
    }

    const msgs: ChatCompletionMessageParam[] = [];
    const projectedRuns = new Set<string>();
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      try {
        const parsed = JSON.parse(trimmed) as {
          __meta?: string;
          runId?: string;
          messages?: unknown[];
        } | ChatCompletionMessageParam;
        if (parsed && typeof parsed === 'object' && '__meta' in parsed) {
          if (
            parsed.__meta === 'run_transcript'
            && typeof parsed.runId === 'string'
            && parsed.runId !== excludeRunId
            && !projectedRuns.has(parsed.runId)
            && Array.isArray(parsed.messages)
            && parsed.messages.every(isModelMessage)
          ) {
            projectedRuns.add(parsed.runId);
            msgs.push(...parsed.messages as ChatCompletionMessageParam[]);
          }
          continue;
        }
        msgs.push(parsed as ChatCompletionMessageParam);
      } catch {
      }
    }

    if (msgs.length === 0) return null;
    const repaired = dropTrailingIncompleteTurn(msgs);
    if (repaired.every((m) => m.role === 'system')) return null;
    return repaired;
  }
}

/**
 * 从首条用户消息确定性派生展示名，不调用模型，也不修改原始消息。
 * 没有用户消息时返回空串，由展示层决定兜底文案。
 */
function deriveName(msgs: ChatCompletionMessageParam[] | null): string {
  if (!msgs) return '';
  const firstUser = msgs.find((m) => m.role === 'user');
  if (!firstUser) return '';
  const text =
    typeof firstUser.content === 'string'
      ? firstUser.content
      : JSON.stringify(firstUser.content ?? '');
  return text.length > DERIVED_NAME_MAX_CHARS
    ? text.slice(0, DERIVED_NAME_MAX_CHARS) + '…'
    : text;
}

function isModelMessage(value: unknown): value is ChatCompletionMessageParam {
  return Boolean(
    value
    && typeof value === 'object'
    && 'role' in value
    && typeof value.role === 'string',
  );
}
