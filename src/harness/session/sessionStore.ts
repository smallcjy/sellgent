import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';

/**
 * Session 与对话历史持久化实现之间的异步边界。
 *
 * 该边界只保存模型消息，用于上下文恢复；写操作的法证记录由 `OperationLog` 独立负责。
 * `load`/`append` 操作当前活跃会话，`create` 或成功的 `loadById` 会切换该所有权。
 */
export interface SessionStore {
  /** 当前活跃路径是否包含非空会话数据。 */
  exists(): Promise<boolean>;

  /**
   * 加载当前活跃会话的可恢复历史。
   * 实现必须容忍缺失和损坏数据，并以 `null` 表示没有可恢复的完整用户回合。
   */
  load(): Promise<ChatCompletionMessageParam[] | null>;

  /**
   * 以 append-only 方式写入当前活跃会话的一段消息。
   * 调用方按回合停止边界提交；实现不得重排或改写既有历史。
   */
  append(messages: ChatCompletionMessageParam[]): Promise<void>;

  /**
   * 将一个 terminal Run 的完整消息作为单个幂等投影写入指定 Session。
   * 同一 run id 的重复物理记录在读取时只展开一次。
   */
  appendRun(
    sessionId: string,
    runId: string,
    messages: ChatCompletionMessageParam[],
  ): Promise<void>;

  /** 归档当前活跃会话并清除活跃指向；没有可归档内容时允许无操作返回。 */
  archive(): Promise<void>;

  /**
   * 从会话事实源派生元信息并按最近活动时间倒序返回。
   * 单个条目不可访问时不得中断整个列表；消息正文不应出现在元信息中。
   */
  list(): Promise<SessionMeta[]>;

  /**
   * 按 id 加载并切换当前活跃会话。
   * 找不到或无法恢复时返回 `null`，并保持原活跃会话不变。
   * `excludeRunId` 表示正在恢复独立 Run；此时尚未产生 Session 文件也应绑定 id 并返回空历史。
   */
  loadById(
    id: string,
    excludeRunId?: string,
  ): Promise<ChatCompletionMessageParam[] | null>;

  /**
   * 创建并切换到新会话。名字可省略，由实现从后续 terminal Run 投影确定性派生。
   */
  create(name?: string): Promise<SessionHandle>;
}

/** 可安全展示的会话索引信息，不包含消息正文。 */
export interface SessionMeta {
  /** 与存储文件绑定的稳定标识；排序语义不编码在 id 中。 */
  id: string;
  /** 用户指定或从首条用户指令确定性派生的展示名。 */
  name: string;
  /** 从可恢复历史派生的用户回合数。 */
  turnCount: number;
  /** 存储实现认定的最后活动时间，供展示和排序。 */
  lastActiveAt: string;
}

/** 新会话的稳定句柄。 */
export interface SessionHandle {
  id: string;
}
