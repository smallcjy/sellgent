export type JsonPrimitive = null | boolean | number | string;
export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };
export type JsonObject = { readonly [key: string]: JsonValue };
export type CapabilityEffect = 'read' | 'composite-write';

/** Capability 向模型公开的工具协议；名称与 schema 在一个 registry generation 内不可变。 */
export interface CapabilityTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: JsonObject;
}

/** 对页面程序结果执行的确定性断言，不允许由模型解释通过与否。 */
export interface CapabilityAssertion {
  readonly pointer: string;
  readonly equals?: JsonPrimitive;
  readonly equalsPointer?: string;
}

/**
 * Capability 的单个命名操作。read 只运行随 artifact 安装的程序；composite-write 必须进入
 * Gate，artifact 本身不能获得写入凭证。
 */
export interface CapabilityOperation {
  readonly name: string;
  readonly tool: CapabilityTool;
  readonly effect: CapabilityEffect;
  /** read 操作只能对应一个随 artifact 安装的固定页面程序。 */
  readonly program?: string;
  /** 可选的单一 JSON literal 占位符，其值只能来自已校验的工具参数。 */
  readonly inputToken?: string;
  readonly programs: readonly string[];
  readonly windowedText?: WindowedTextRuntime;
  readonly progress: string;
}

/** 通用虚拟窗口文本协议；DOM 选择与页面知识全部留在 artifact 程序中。 */
export interface WindowedTextRuntime {
  readonly kind: 'windowed-text';
  readonly scan: string;
  readonly scroll: string;
  readonly seek: string;
  readonly text: string;
  readonly uniform: Readonly<Record<string, { readonly column: string; readonly slots: number }>>;
  readonly collection?: {
    readonly field: string;
    readonly row: string;
    readonly column: string;
  };
  readonly context?: {
    readonly token: string;
    readonly value: JsonValue;
  };
}

/** 页面是否可激活 Capability 的探测协议；URL 匹配只是候选条件，断言必须全部成立。 */
export interface CapabilityActivation {
  readonly urlPatterns: readonly string[];
  readonly probeOperation: string;
  readonly assertions: readonly CapabilityAssertion[];
}

/** read 操作成功后的事实提取协议；验证结果可形成经验记录，但永不表示发生了写入。 */
export interface CapabilityVerification {
  readonly operation: string;
  readonly assertions: readonly CapabilityAssertion[];
  readonly facts: Readonly<Record<string, string>>;
}

/** 从受信任本地文件系统加载并完成结构校验的页面 Capability。 */
export interface InstalledPageCapability {
  readonly id: string;
  readonly fingerprint: string;
  /** 兼容旧 manifest 的版本字段；由 runtime 生成并始终等于内容指纹。 */
  readonly version: string;
  readonly description: string;
  readonly prompt: string;
  readonly source: 'filesystem';
  readonly activation: CapabilityActivation;
  readonly operations: readonly CapabilityOperation[];
  readonly verifications: readonly CapabilityVerification[];
  matches(url: string): boolean;
  program(path: string): string;
}

export type CapabilityLoadDiagnosticCode =
  | 'registry-unavailable'
  | 'missing-document'
  | 'invalid-frontmatter'
  | 'missing-program'
  | 'invalid-program'
  | 'duplicate-id'
  | 'duplicate-tool-name';

export interface CapabilityLoadDiagnostic {
  readonly directory: string;
  readonly capabilityId?: string;
  readonly code: CapabilityLoadDiagnosticCode;
  readonly message: string;
}

/**
 * Registry 的不可变读取视图。generation 变化表示磁盘 artifact 集合已更新，旧模型回合仍须
 * 绑定其原始 snapshot，不能在分发时偷偷切换工具定义。
 */
export interface CapabilityRegistrySnapshot {
  readonly generation: number;
  readonly capabilities: readonly InstalledPageCapability[];
  readonly diagnostics: readonly CapabilityLoadDiagnostic[];
}

/** Capability 加载与查找边界；refresh 才允许推进 generation。 */
export interface CapabilityRegistry {
  refresh(): CapabilityRegistrySnapshot;
  current(): CapabilityRegistrySnapshot;
  capabilityForTool(
    toolName: string,
    snapshot?: CapabilityRegistrySnapshot,
  ): InstalledPageCapability | undefined;
}

/** 由确定性验证产生的只读经验记录，不包含模型声明的事实或任何写入结果。 */
export interface CapabilityExperience {
  readonly recordType: 'capability_experience';
  readonly timestamp: string;
  readonly capability: {
    readonly id: string;
    readonly fingerprint: string;
    readonly source: 'filesystem';
  };
  readonly verification: {
    readonly operation: string;
    readonly facts: Readonly<Record<string, JsonValue>>;
    readonly wrote: false;
  };
}
