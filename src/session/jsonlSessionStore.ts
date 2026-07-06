import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readdir, readFile, rename, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { SessionHandle, SessionMeta, SessionStore } from './sessionStore.js';
import { dropTrailingIncompleteTurn } from '../agent/history.js';
import { splitTurns } from '../agent/tokenEstimate.js';

/** 派生名截断长度（首条用户指令前 N 字，确定性截断，不引 LLM，§10-2）。 */
const DERIVED_NAME_MAX_CHARS = 60;

/**
 * 会话存储的本地 JSONL 实现（v0.0.4 单文件 → v0.4.1 每会话一文件，实现计划 §4.2）。
 *
 * - 格式：JSONL，逐消息一行（仿 openclaw / claude-code transcript），历史文件字节格式不变。
 * - 存储组织（v0.4.1 受控扩展）：每会话一文件 `sessions/<id>.jsonl`；**无中央索引**——
 *   `list()` 扫目录 + 逐文件懒派生元信息（三样本共识：claude-code / OpenHarness / openclaw
 *   均不维护中央 sidecar 索引，理由是索引会与实际 transcript 漂移，见
 *   `doc/specs/notes/v0.4.1_session_management_study.md` §跨样本铁律 1，
 *   呼应本项目 [[safe-degrade-must-be-distinguishable]]）。
 * - 迁移（v0.4.1）：首次升级时旧单文件 `last.jsonl`（`filePath` 构造参数指向的路径）若仍存在，
 *   原子 `rename` 为一个具名会话文件——保留全部字节、不丢历史（NF-2.3）；rename 后旧文件消失，
 *   幂等判据天然是「`last.jsonl` 是否仍在」，不靠索引。
 * - 恢复：逐行 JSON.parse，坏行 / 半截尾行跳过；空 / 全损坏返回 null；
 *   尾部不成对回合丢弃，保证恢复出的历史每个 tool_call 成对（NF-2.2 / NF-1.2）。
 *   `load()` 与 `loadById()` 共用同一段解析逻辑（私有 `parseHistoryFile`），字节不改。
 * - 凭证零泄露（NF-3.1）：写入对象是 ChatCompletionMessageParam（system + 对话 + 工具消息），
 *   结构上无 apiKey 字段；凭证只在 config / OpenAiClient 经 env 流转，从不进会话历史。
 *
 * 单进程单会话假设（需求 §4.8 / v0.4.1 §5.8）：不做文件锁 / 多进程并发写保护。
 */
export class JsonlSessionStore implements SessionStore {
  /** 当前活跃会话 id（append/load 操作它）；null = 尚未迁移/尚未新建，指向旧单文件语义。 */
  private activeId: string | null = null;
  private migrated = false;

  constructor(private readonly filePath: string) {}

  private get dir(): string {
    return dirname(this.filePath);
  }

  private sessionFile(id: string): string {
    return join(this.dir, `${id}.jsonl`);
  }

  /** 活跃会话当前落盘路径（迁移/新建前指向旧单文件路径，兼容既有语义）。 */
  private get activeFile(): string {
    return this.activeId ? this.sessionFile(this.activeId) : this.filePath;
  }

  /** id 生成（§10-2，三样本共识：裸 uuid 族，id 内不编码时间戳）。排序靠 mtime，不靠 id。 */
  private newId(): string {
    return randomUUID();
  }

  // ── 迁移（首次升级，不变量 7 / V-05）──
  // 幂等判据不靠「索引是否存在」（已无索引），改为「旧 last.jsonl 是否仍在」——
  // rename 后旧文件消失，天然幂等，不会重复迁移。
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
    if (!exists) return; // 无旧单文件（已迁移过 / 全新安装）→ 跳过
    const id = this.newId();
    await mkdir(this.dir, { recursive: true });
    await rename(this.filePath, this.sessionFile(id)); // 保留全部字节，不丢历史（V-05）
    this.activeId = id; // 迁移出的会话即为当前活跃会话（延续既有单会话续接语义）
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

  async append(messages: ChatCompletionMessageParam[]): Promise<void> {
    await this.migrateIfNeeded();
    if (messages.length === 0) return;
    // ★不隐式新建：无活跃会话时 activeFile 天然回退到旧单文件路径 filePath（NF-2.2 向后兼容）。
    //   活跃会话只由 create() 或迁移建立——append 绝不悄悄开一个新 uuid 会话（V-06）。
    await mkdir(this.dir, { recursive: true });
    const lines = messages.map((m) => JSON.stringify(m)).join('\n') + '\n';
    await appendFile(this.activeFile, lines, 'utf-8');
  }

  async load(): Promise<ChatCompletionMessageParam[] | null> {
    await this.migrateIfNeeded();
    return this.parseHistoryFile(this.activeFile);
  }

  async archive(): Promise<void> {
    await this.migrateIfNeeded();
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const path = this.activeFile;
      const archived = path.replace(/\.jsonl$/i, `.${stamp}.jsonl`);
      const target = archived === path ? `${path}.${stamp}` : archived;
      await rename(path, target);
    } catch {
      // 无旧文件可归档（或重命名失败）：忽略，不影响开新会话。
    } finally {
      this.activeId = null; // 归档后回到「无活跃会话」，下次 append/load 前须新建
    }
  }

  // ── v0.4.1 新增三方法 ──

  async list(): Promise<SessionMeta[]> {
    await this.migrateIfNeeded();
    let files: string[];
    try {
      files = (await readdir(this.dir)).filter(
        (f) => f.endsWith('.jsonl') && f !== 'last.jsonl',
      );
    } catch {
      return []; // 目录不存在 → 无会话（成功态空列表，与「读失败」在调用层可区分）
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
        // 个别文件损坏 → 跳过该条，不整体中断（NF-3.2 / 安全降级须可区分）
      }
    }
    return metas.sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt)); // mtime 倒序（三样本共识排序）
  }

  /**
   * 按 id 加载历史，并把该会话设为当前活跃会话（v0.4.1，实现计划 §4.5 CLI 切换语义）：
   * 后续 append() 落到这个会话文件——「加载即切换」，与既有单会话模型 load() 隐含操作
   * 「当前活跃会话」一致语义的自然延伸。找不到 / 损坏 → null，且不改变原活跃会话（安全降级）。
   */
  async loadById(id: string): Promise<ChatCompletionMessageParam[] | null> {
    const msgs = await this.parseHistoryFile(this.sessionFile(id));
    if (msgs) this.activeId = id;
    return msgs;
  }

  async create(name?: string): Promise<SessionHandle> {
    const id = this.newId();
    this.activeId = id; // 新建即设为活跃会话：后续 append 落到这个文件（文件在首次 append 时才落盘）
    if (name) {
      // 显式命名：作为首条追加前的种子行，供 list() 懒派生识别（不进消息解析路径，NF-3.1）。
      await mkdir(this.dir, { recursive: true });
      await appendFile(this.sessionFile(id), JSON.stringify({ __meta: 'session_name', name }) + '\n', 'utf-8');
    }
    return { id };
  }

  /** 读取显式命名种子行（create(name) 写入的首行 __meta）；无则 null（回退派生名）。 */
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
        // 忽略解析失败行，继续找 __meta 行
      }
    }
    return null;
  }

  // ── 私有：既有解析路径（逐行容错 + 尾部不成对丢弃），load() / loadById() 共用，字节不改 ──
  private async parseHistoryFile(path: string): Promise<ChatCompletionMessageParam[] | null> {
    let raw: string;
    try {
      raw = await readFile(path, 'utf-8');
    } catch {
      return null; // 文件缺失 → 调用方安全降级（NF-2.2）
    }

    const msgs: ChatCompletionMessageParam[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      try {
        const parsed = JSON.parse(trimmed) as { __meta?: string } | ChatCompletionMessageParam;
        if (parsed && typeof parsed === 'object' && '__meta' in parsed) continue; // 名字种子行，非消息（不污染解析）
        msgs.push(parsed as ChatCompletionMessageParam);
      } catch {
        // 损坏行（含崩溃写到一半的半截尾行）：跳过、不崩（NF-2.2）。
      }
    }

    if (msgs.length === 0) return null; // 空 / 全损坏 → 当作无会话
    const repaired = dropTrailingIncompleteTurn(msgs);
    // 仅剩 system（无任何完整回合）等价于无可恢复历史。
    if (repaired.every((m) => m.role === 'system')) return null;
    return repaired;
  }
}

/**
 * 会话名派生（未显式命名时的兜底）：取首条 user 消息内容，确定性截断
 * （不引 LLM 生成标题，呼应做减法，§10-2）。无 user 消息 / 无历史 → 空串。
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
