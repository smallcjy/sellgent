import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';

/**
 * 会话存储抽象边界。
 *
 * 与 `ProductStore`、`OperationLog` 同范式：接口定义边界，
 * JSONL 文件存储是实现。后续若换 SQLite / 远程会话服务，只换实现、
 * 不动循环与会话状态对象（Session）的使用契约。
 *
 * 与操作审计日志（OperationLog）是两套独立持久化：
 * 前者存「对话历史」服务于上下文恢复，后者存「写操作法证留痕」服务于审计；
 * 裁剪与持久化只针对会话历史，绝不合并或波及审计日志。
 *
 * 起步只维护「最近一段会话」一个恢复点，后续受控扩展为具名多会话：新增
 * list / loadById / create 三方法；既有四方法签名与行为不变（向后兼容）。分支 / fork 仍不做。
 */
export interface SessionStore {
  /** 是否存在上次会话（启动时判断是否提供「继续」选项）。 */
  exists(): Promise<boolean>;

  /**
   * 加载上次会话的全量历史。
   * 逐行容错（坏行跳过）、尾部不成对回合丢弃；缺失 / 空 / 全损坏时返回 null
   * （调用方安全降级为新会话）。
   */
  load(): Promise<ChatCompletionMessageParam[] | null>;

  /**
   * 追加一段消息（每轮结束调用，append-only）。
   * 使进程意外退出后仍能恢复到最近一轮。
   */
  append(messages: ChatCompletionMessageParam[]): Promise<void>;

  /** 开新会话前归档旧会话文件（带时间戳备份，不丢历史、可追溯）。 */
  archive(): Promise<void>;

  /**
   * 列出所有会话的元信息。
   * 扫描会话目录 + 逐文件懒派生元信息，不维护中央索引——中央索引会与实际
   * transcript 漂移（写了会话漏更新索引 = 会话「消失」），扫描以 transcript
   * 本身为唯一事实源，列表永不与实际不符。个别会话文件损坏时跳过该条目，
   * 不整体中断。按 lastActiveAt 倒序返回。
   */
  list(): Promise<SessionMeta[]>;

  /**
   * 按 id 加载指定会话的全量历史。
   * 语义同 load()（逐行容错 + 尾部不成对丢弃）；找不到 id 或损坏 → null（安全降级，同 load() 约定）。
   */
  loadById(id: string): Promise<ChatCompletionMessageParam[] | null>;

  /**
   * 新建一个具名会话。未传 name 时自动摘要（确定性截断首条指令，不引 LLM，呼应做减法）。
   * 返回句柄含 id，供后续 append / loadById 使用。
   */
  create(name?: string): Promise<SessionHandle>;
}

/**
 * 会话元信息（list() 返回；绝不含消息正文 / 凭证）。
 */
export interface SessionMeta {
  /** 稳定 id（裸 randomUUID）；id 内不编码时间戳，排序靠 mtime。 */
  id: string;
  /** 人读名：用户命名，或自动摘要首条指令（确定性截断，不引 LLM）。 */
  name: string;
  /** 回合数（list 时从文件懒派生，无中央索引）。 */
  turnCount: number;
  /** 最后活动时间（取文件 mtime），list 展示 / 排序用。 */
  lastActiveAt: string;
}

/** create() 返回的句柄：含 id 供后续 append / loadById 使用。 */
export interface SessionHandle {
  id: string;
}
