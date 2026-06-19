import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';

/**
 * 会话存储抽象边界（v0.0.4，需求 §3 / NF-5.1）。
 *
 * 与 v0.0.1 起的 `ProductStore`、`OperationLog` 同范式：接口定义边界，
 * JSONL 文件存储是实现。后续若换 SQLite / 远程会话服务，只换实现、
 * 不动循环与会话状态对象（Session）的使用契约。
 *
 * 与操作审计日志（OperationLog）是两套独立持久化（NF-1.1）：
 * 前者存「对话历史」服务于上下文恢复，后者存「写操作法证留痕」服务于审计；
 * 本版的裁剪与持久化只针对会话历史，绝不合并或波及审计日志。
 *
 * 单会话模型（需求 §2.4 / §4.8）：只维护「最近一段会话」一个恢复点，
 * 接口刻意不含 list / loadById / 分支——多会话命名管理本版不做。
 */
export interface SessionStore {
  /** 是否存在上次会话（启动时判断是否提供「继续」选项）。 */
  exists(): Promise<boolean>;

  /**
   * 加载上次会话的全量历史。
   * 逐行容错（坏行跳过）、尾部不成对回合丢弃；缺失 / 空 / 全损坏时返回 null
   * （调用方安全降级为新会话，NF-2.2）。
   */
  load(): Promise<ChatCompletionMessageParam[] | null>;

  /**
   * 追加一段消息（每轮结束调用，append-only）。
   * 使进程意外退出后仍能恢复到最近一轮（NF-2.2 崩溃可恢复）。
   */
  append(messages: ChatCompletionMessageParam[]): Promise<void>;

  /** 开新会话前归档旧会话文件（带时间戳备份，不丢历史、可追溯）。 */
  archive(): Promise<void>;
}
