import { appendFile, mkdir, readFile, rename, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { SessionStore } from './sessionStore.js';
import { dropTrailingIncompleteTurn } from '../agent/history.js';

/**
 * 会话存储的本地 JSONL 实现（v0.0.4，实现计划 §4.3）。
 *
 * - 格式：JSONL，逐消息一行（仿 openclaw / claude-code transcript）。
 * - 落盘：append-only，每轮结束追加本轮新增消息——只写增量、不重写全量，
 *   简单、抗崩、崩溃只丢最后未完一行（NF-2.2）。
 * - 恢复：逐行 JSON.parse，坏行 / 半截尾行跳过；空 / 全损坏返回 null；
 *   尾部不成对回合丢弃，保证恢复出的历史每个 tool_call 成对（NF-2.2 / NF-1.2）。
 * - 凭证零泄露（NF-3.1）：写入对象是 ChatCompletionMessageParam（system + 对话 + 工具消息），
 *   结构上无 apiKey 字段；凭证只在 config / OpenAiClient 经 env 流转，从不进会话历史。
 *
 * 单进程单会话假设（需求 §4.8）：不做文件锁 / 多进程并发写保护。
 */
export class JsonlSessionStore implements SessionStore {
  constructor(private readonly filePath: string) {}

  async exists(): Promise<boolean> {
    try {
      const s = await stat(this.filePath);
      return s.isFile() && s.size > 0;
    } catch {
      return false;
    }
  }

  async append(messages: ChatCompletionMessageParam[]): Promise<void> {
    if (messages.length === 0) return;
    await mkdir(dirname(this.filePath), { recursive: true });
    const lines = messages.map((m) => JSON.stringify(m)).join('\n') + '\n';
    await appendFile(this.filePath, lines, 'utf-8');
  }

  async load(): Promise<ChatCompletionMessageParam[] | null> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf-8');
    } catch {
      return null; // 文件缺失 → 调用方新建空会话（NF-2.2）
    }

    const msgs: ChatCompletionMessageParam[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      try {
        msgs.push(JSON.parse(trimmed) as ChatCompletionMessageParam);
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

  async archive(): Promise<void> {
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const archived = this.filePath.replace(/\.jsonl$/i, `.${stamp}.jsonl`);
      // 若文件名不以 .jsonl 结尾，回退为追加后缀。
      const target =
        archived === this.filePath ? `${this.filePath}.${stamp}` : archived;
      await rename(this.filePath, target);
    } catch {
      // 无旧文件可归档（或重命名失败）：忽略，不影响开新会话。
    }
  }
}
