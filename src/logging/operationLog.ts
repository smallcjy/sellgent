import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

/** 写操作的结果状态（NF-4.2）。 */
export type OperationStatus = 'executed' | 'cancelled' | 'failed';

/** 一条操作日志记录。绝不含凭证（NF-3.1）。 */
export interface OperationLogEntry {
  timestamp: string;
  /** 触发本次操作的原始自然语言指令。 */
  rawInstruction: string;
  /** 解析出的工具调用。 */
  toolCall: { name: string; args: unknown };
  /** 操作前的值快照。 */
  before: unknown;
  /** 操作后的值快照（取消 / 失败时可与 before 相同或省略）。 */
  after: unknown;
  status: OperationStatus;
  /** 失败时的错误信息。 */
  error?: string;
}

/**
 * 操作日志 —— 写类操作 append JSONL（NF-4.2）。
 * 单 append、人类可读、进程退出后仍在。
 */
export class OperationLog {
  constructor(private readonly filePath: string) {}

  async append(entry: OperationLogEntry): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    await appendFile(this.filePath, JSON.stringify(entry) + '\n', 'utf-8');
  }
}
