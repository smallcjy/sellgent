export type JsonPrimitive = null | boolean | number | string;
export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };
export type JsonObject = { readonly [key: string]: JsonValue };
export type CapabilityEffect = 'read' | 'composite-write';

export interface CapabilityTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: JsonObject;
}

export interface CapabilityAssertion {
  readonly pointer: string;
  readonly equals?: JsonPrimitive;
  readonly equalsPointer?: string;
}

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
}

export interface CapabilityActivation {
  readonly urlPatterns: readonly string[];
  readonly probeOperation: string;
  readonly assertions: readonly CapabilityAssertion[];
}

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

export interface CapabilityRegistrySnapshot {
  readonly generation: number;
  readonly capabilities: readonly InstalledPageCapability[];
  readonly diagnostics: readonly CapabilityLoadDiagnostic[];
}

export interface CapabilityRegistry {
  refresh(): CapabilityRegistrySnapshot;
  current(): CapabilityRegistrySnapshot;
  capabilityForTool(
    toolName: string,
    snapshot?: CapabilityRegistrySnapshot,
  ): InstalledPageCapability | undefined;
}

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
