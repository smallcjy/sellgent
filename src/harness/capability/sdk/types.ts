import type {
  Channel,
  ChannelOutcome,
  VerifiedChannelOutcome,
} from '../../channel/channel.js';
import type { ApprovalCredential } from '../../gate/credential.js';

export type JsonPrimitive = null | boolean | number | string;
export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };
export type JsonObject = { readonly [key: string]: JsonValue };
export type CapabilityEffect = 'read' | 'composite-write';

/**
 * Capability 向模型披露的单个操作协议。
 *
 * @property name - 插件内稳定的操作名。
 * @property tool - 供模型理解和 Host 校验输入的工具描述。
 * @property progress - 运行时展示的英文进度文本。
 */
export type CapabilityOperationBase = {
  name: string;
  tool: CapabilityTool;
  progress: string;
};

/**
 * Capability 向模型公开的工具描述。
 *
 * @property name - 插件私有工具名，用于持久化绑定和旧 Run 恢复。
 * @property description - 操作语义的英文说明。
 * @property parameters - Host 在执行前验证的 JSON Schema 子集。
 */
export type CapabilityTool = {
  name: string;
  description: string;
  parameters: JsonObject;
};

/**
 * Page Capability 操作；页面写入只能表达为共享 Gate 接管的复合写。
 *
 * @property effect - read 直接执行；composite-write 必须先生成通用变更清单。
 */
export type PageCapabilityOperation = CapabilityOperationBase & {
  effect: CapabilityEffect;
};

/** Domain Capability 只能表达无浏览器副作用的确定性读取。 */
export type DomainCapabilityOperation = CapabilityOperationBase & {
  effect: 'read';
};

export type CapabilityOperation = PageCapabilityOperation | DomainCapabilityOperation;

/**
 * 对插件结果执行的确定性 JSON Pointer 断言。
 *
 * @property pointer - 结果中的 JSON Pointer。
 * @property equals - 与固定 JSON primitive 比较；与 equalsPointer 互斥。
 * @property equalsPointer - 与结果中另一位置比较；与 equals 互斥。
 */
export type CapabilityAssertion = {
  pointer: string;
  equals?: JsonPrimitive;
  equalsPointer?: string;
};

/**
 * Page Capability 的页面激活契约。
 *
 * @property urlPatterns - 只用于缩小候选集合的 URL pattern。
 * @property probeOperation - 由 Page 插件实现的只读探测操作。
 * @property assertions - 探测结果必须同时满足的确定性断言。
 */
export type CapabilityActivation = {
  urlPatterns: readonly string[];
  probeOperation: string;
  assertions: readonly CapabilityAssertion[];
};

/**
 * 成功读取后可写入 Memory 的事实提取契约。
 *
 * @property operation - 被验证的操作名。
 * @property assertions - 结果可作为经验前必须满足的断言。
 * @property facts - 经验字段到结果 JSON Pointer 的映射。
 */
export type CapabilityVerification = {
  operation: string;
  assertions: readonly CapabilityAssertion[];
  facts: Readonly<Record<string, string>>;
};

/**
 * Page Capability 的类型层定义。
 *
 * @property kind - 固定 page 判别值。
 * @property id - 跨版本稳定的插件 ID。
 * @property description - 渐进披露使用的一句话英文说明。
 * @property activation - 当前实时页面必须证明的激活条件。
 * @property operations - 页面读取和经 Gate 写入的语义操作。
 * @property verifications - 可形成只读经验的确定性事实提取规则。
 */
export type PageCapabilityDefinition = {
  kind: 'page';
  id: string;
  description: string;
  activation: CapabilityActivation;
  operations: readonly PageCapabilityOperation[];
  verifications: readonly CapabilityVerification[];
};

/**
 * Domain Capability 的类型层定义。
 *
 * @property kind - 固定 domain 判别值。
 * @property id - 跨版本稳定的插件 ID。
 * @property description - 渐进披露使用的一句话英文说明。
 * @property operations - 不接触浏览器的确定性只读操作。
 * @property verifications - 可形成使用经验的确定性事实提取规则。
 *
 * @remarks Domain 定义没有 activation 字段，也不能声明 composite-write。
 */
export type DomainCapabilityDefinition = {
  kind: 'domain';
  id: string;
  description: string;
  operations: readonly DomainCapabilityOperation[];
  verifications: readonly CapabilityVerification[];
};

/** Page 与 Domain 在类型层互斥的 Capability 定义。 */
export type CapabilityDefinition = PageCapabilityDefinition | DomainCapabilityDefinition;

/**
 * Artifact Store 交给插件实现的不可变包资源。
 *
 * @property prompt - 当前插件的渐进披露正文。
 * @property program - 读取一个已安装、参与指纹的固定页面程序。
 * @property renderProgram - 以 JSON literal 安全替换固定程序中的保留 token。
 */
export type CapabilityPackageResources = {
  prompt: string;
  program(path: string): string;
  renderProgram(path: string, values: Readonly<Record<string, unknown>>): string;
};

/** Artifact Store 在实例化实现时提供的内容绑定身份。 */
export type CapabilityInstallationIdentity = {
  id: string;
  fingerprint: string;
  version: string;
};

/** Page 插件获得的最小浏览器权限，不暴露普通 Channel write。 */
export type PageCapabilityRuntimePort = Pick<
  Channel,
  'runFixedProgram' | 'withApprovedFixedProgramExecution'
>;

/**
 * Gate 可展示和持久绑定的单个语义变化。
 *
 * @property id - 不含临时 DOM ref 的稳定目标 ID。
 * @property verb - 共享敏感度分类器理解的浏览器写动词。
 * @property args - 不含可执行 ref 的分类输入。
 * @property label - 确认卡显示的目标名称。
 * @property groupLabel - 多个同类目标在确认卡中的可选分组名。
 * @property before - 写前外部事实。
 * @property after - 获批后允许写入的值。
 */
export type CapabilityChangeTarget = {
  id: string;
  verb: string;
  args: readonly string[];
  label: string;
  groupLabel?: string;
  before: JsonValue;
  after: JsonValue;
};

/**
 * Page 插件 prepare 阶段生成的通用写清单。
 *
 * @property binding - 覆盖插件、页面、输入和全部目标的稳定绑定。
 * @property pageDigest - prepare 时的页面身份。
 * @property targets - Gate 将展示并批准的完整变化集合。
 * @property notes - 与跳过或限制有关的英文确认说明。
 * @property expectedBefore - Durable reconciliation 使用的规范化写前状态。
 * @property expectedAfter - Durable reconciliation 使用的规范化写后状态。
 * @property columnVerified - 插件是否把列身份纳入目标绑定。
 * @property emptyMessage - 没有可写目标时返回的插件语义说明。
 * @property opaquePlan - 仅由生成该计划的插件解释的进程内状态。
 */
export type PreparedCapabilityWrite = {
  binding: string;
  pageDigest: string;
  targets: readonly CapabilityChangeTarget[];
  notes: readonly string[];
  expectedBefore: string;
  expectedAfter: string;
  columnVerified: boolean;
  emptyMessage: string;
  opaquePlan: unknown;
};

/**
 * Page 插件实现；Host 负责绑定和分发，插件负责页面语义。
 *
 * @property executeRead - 执行插件定义的页面读取操作。
 * @property prepareWrite - 只读生成完整通用写清单。
 * @property applyWrite - 仅在 Gate 提供单次凭证后执行并回读。
 */
export type PageCapabilityImplementation = {
  executeRead(
    port: PageCapabilityRuntimePort,
    operation: PageCapabilityOperation,
    input: JsonValue,
    signal?: AbortSignal,
  ): Promise<ChannelOutcome>;
  prepareWrite(
    port: PageCapabilityRuntimePort,
    operation: PageCapabilityOperation,
    input: JsonValue,
    signal?: AbortSignal,
  ): Promise<{ ok: true; plan: PreparedCapabilityWrite } | { ok: false; message: string }>;
  applyWrite(
    port: PageCapabilityRuntimePort,
    plan: PreparedCapabilityWrite,
    credential: ApprovalCredential,
    signal?: AbortSignal,
  ): Promise<VerifiedChannelOutcome>;
};

/**
 * Domain 插件实现。
 *
 * @property executeRead - 运行确定性计算；该接口没有浏览器端口或批准凭证。
 */
export type DomainCapabilityImplementation = {
  executeRead(
    operation: DomainCapabilityOperation,
    input: JsonValue,
    signal?: AbortSignal,
  ): Promise<ChannelOutcome>;
};

/**
 * Page 代码插件的安装源。
 *
 * @property directory - Artifact Store 中的包目录名。
 * @property implementationRevision - 代码变化时必须推进的实现身份。
 * @property promptPath - 包内渐进披露文档路径。
 * @property programPaths - 包内参与指纹的固定页面程序。
 * @property definition - 受 TypeScript 校验的 Page 定义。
 * @property create - 使用已指纹化资源构造页面实现。
 */
export type PageCapabilityPluginSource = {
  directory: string;
  implementationRevision: string;
  promptPath: string;
  programPaths: readonly string[];
  definition: PageCapabilityDefinition;
  create(
    resources: CapabilityPackageResources,
    identity: CapabilityInstallationIdentity,
  ): PageCapabilityImplementation;
};

/**
 * Domain 代码插件的安装源。
 *
 * @property directory - Artifact Store 中的包目录名。
 * @property implementationRevision - 代码变化时必须推进的实现身份。
 * @property promptPath - 包内渐进披露文档路径。
 * @property definition - 受 TypeScript 校验且没有 activation 的 Domain 定义。
 * @property create - 构造不持有浏览器权限的确定性实现。
 */
export type DomainCapabilityPluginSource = {
  directory: string;
  implementationRevision: string;
  promptPath: string;
  definition: DomainCapabilityDefinition;
  create(
    resources: CapabilityPackageResources,
    identity: CapabilityInstallationIdentity,
  ): DomainCapabilityImplementation;
};

export type CapabilityPluginSource = PageCapabilityPluginSource | DomainCapabilityPluginSource;

type InstalledCapabilityBase = {
  fingerprint: string;
  version: string;
  prompt: string;
  source: 'plugin';
};

/** 已由 Artifact Store 指纹化并实例化的 Page 插件。 */
export type InstalledPageCapability = PageCapabilityDefinition & InstalledCapabilityBase & {
  implementation: PageCapabilityImplementation;
};

/** 已由 Artifact Store 指纹化并实例化的 Domain 插件。 */
export type InstalledDomainCapability = DomainCapabilityDefinition & InstalledCapabilityBase & {
  implementation: DomainCapabilityImplementation;
};

/** Host 可披露和调用的已安装代码插件。 */
export type InstalledCapability = InstalledPageCapability | InstalledDomainCapability;

export type CapabilityLoadDiagnosticCode =
  | 'registry-unavailable'
  | 'missing-document'
  | 'missing-resource'
  | 'invalid-plugin'
  | 'invalid-program'
  | 'duplicate-id'
  | 'duplicate-tool-name';

/**
 * 单个插件安装失败的隔离诊断。
 *
 * @property directory - 插件包目录。
 * @property capabilityId - 定义已可读取时的稳定 ID。
 * @property code - 可聚合的安装失败分类。
 * @property message - 供日志诊断的英文详情。
 */
export type CapabilityLoadDiagnostic = {
  directory: string;
  capabilityId?: string;
  code: CapabilityLoadDiagnosticCode;
  message: string;
};

/**
 * Registry 的不可变读取视图。
 *
 * @property generation - 仅在已安装插件内容变化时推进。
 * @property capabilities - 当前有效的 Page/Domain 插件联合。
 * @property diagnostics - 不阻断其他插件的隔离安装错误。
 */
export type CapabilityRegistrySnapshot = {
  generation: number;
  capabilities: readonly InstalledCapability[];
  diagnostics: readonly CapabilityLoadDiagnostic[];
};

/** Artifact Store 向 Host 暴露的插件 registry。 */
export type CapabilityRegistry = {
  refresh(): CapabilityRegistrySnapshot;
  current(): CapabilityRegistrySnapshot;
  capabilityForTool(
    toolName: string,
    snapshot?: CapabilityRegistrySnapshot,
  ): InstalledCapability | undefined;
};
