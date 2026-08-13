/**
 * Memory 持久化边界，与 Session 历史和 OperationLog 相互独立：三者分别服务于会话恢复、
 * 写入取证和跨会话召回。清理 Memory 绝不能影响审计记录。
 *
 * Memory 只能缩短决策路径，不能缩短确认路径；任何召回内容都不能改变 Gate 的写入规则。
 */

/**
 * Memory 类型同时决定作用域：site_knowledge 按 origin 跨账号共享；working_strategy 与
 * route 按 origin+account 隔离。不确定时必须选择 working_strategy，宁可少共享，也不能把
 * 账号偏好泄漏到其他账号。
 *
 * route 还必须携带 landmark，并由确定性代码校验后才能注入，避免模型沿用过期路径。
 */
export type MemoryKind = 'site_knowledge' | 'working_strategy' | 'route';

/** 一条 Memory 记录，绝不保存 credential 或运行时密钥。 */
export interface MemoryEntry {
  /** 稳定 ID，供用户删除。 */
  id: string;
  kind: MemoryKind;
  /** 该 Memory 适用的 origin。 */
  origin: string;
  /**
   * origin 内的账号身份，以实际决定登录态的 Chrome profile 表示。site_knowledge 不随
   * 账号变化，因此不含该字段。
   */
  account?: string;
  /** 学到的内容，尽可能保留用户原意。 */
  text: string;
  /**
   * 用户作出纠正时面对的提议。脱离 trigger 的“使用全名”等纠正无法在以后正确解释。
   */
  trigger?: string;
  /** 学习时间的 ISO 时间戳。 */
  learnedAt: string;
  /**
   * 出现次数；同一策略在第二个账号重复出现时，可据此提升到 origin 作用域。
   */
  timesSeen: number;
  /**
   * 该 Memory 被注入后任务成功的次数。
   */
  successCount: number;
  /**
   * 该 Memory 被注入后任务失败的次数。
   */
  failureCount: number;
  /** 仅 kind=route 时存在。 */
  route?: RouteDetail;
}

/**
 * 可复用目标路径及其可信证据。只保存自然语言提示，不保存 selector 或可直接重放的动作；
 * 模型仍须读取实时页面、逐步决策，所有写入仍经过 Gate。
 */
export interface RouteDetail {
  /**
   * 用户目标，也是检索键；同一站点的不同任务不能互相召回错误 route。
   */
  goal: string;
  /** 自然语言路径，不含 selector。 */
  path: string;
  /**
   * 证明目的地仍是学习时页面的 landmark；任一无法解析即丢弃 route。
   */
  landmarks: readonly { role: string; name: string }[];
  /**
   * 捕获 landmark 时的 URL；先比较它再扫描 snapshot，既节省读取，也避免其他页面上
   * 偶然同名的 landmark 误通过。
   */
  capturedAt: string;
}

/** 待写入 Memory；ID、时间与计数字段由 Store 分配。 */
export type NewMemoryEntry = Omit<
  MemoryEntry,
  'id' | 'learnedAt' | 'timesSeen' | 'successCount' | 'failureCount'
>;

export interface MemoryStore {
  /**
   * 保存一条 Memory。近重复记录折叠到已有项并增加 timesSeen，避免重复纠正无界扩大语料。
   */
  remember(entry: NewMemoryEntry): Promise<void>;

  /**
   * 召回当前页面适用的 site_knowledge 与账号级 working_strategy，按时间倒序并限制数量。
   * route 刻意排除，必须经目标匹配和 landmark 过期校验后单独召回。
   */
  recall(origin: string, account: string | undefined, limit?: number): Promise<MemoryEntry[]>;

  /**
   * 返回 origin+account 下的 route 候选。Store 不决定候选是否可信，目标匹配和 landmark
   * 校验属于能够观察实时页面的调用层。
   */
  routes(origin: string, account: string | undefined): Promise<MemoryEntry[]>;

  /** 返回全部记录，最新优先，供用户列表使用。 */
  all(): Promise<MemoryEntry[]>;

  /** 按 ID 删除；未找到时返回 false。 */
  forget(id: string): Promise<boolean>;

  /**
   * 记录该 Memory 参与的任务成功或失败，用于后续过滤低收益记忆。
   */
  markOutcome(id: string, success: boolean): Promise<void>;
}
