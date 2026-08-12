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
  /** A read operation is exactly one fixed page program. */
  readonly program?: string;
  /** Optional single JSON-literal placeholder supplied from validated tool arguments. */
  readonly inputToken?: string;
  readonly programs: readonly string[];
  readonly windowedText?: WindowedTextRuntime;
  readonly progress: string;
}

/** Generic virtual-window text manifest protocol, with all DOM knowledge in the artifact. */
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

/** A trusted, filesystem-backed page capability. */
export interface InstalledPageCapability {
  readonly id: string;
  readonly fingerprint: string;
  /** Legacy manifest field; runtime-owned and equal to the content fingerprint. */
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
