import type {
  Channel,
  ChannelOutcome,
  VerifiedChannelOutcome,
} from '../../channel/channel.js';
import type { ApprovalCredential } from '../../gate/credential.js';
import { pageProgramEvidence } from '../sdk/evidence.js';
import type {
  CapabilityOperation,
  DomainCapabilityOperation,
  InstalledCapability,
  InstalledDomainCapability,
  InstalledPageCapability,
  JsonValue,
  PageCapabilityOperation,
  PreparedCapabilityWrite,
} from '../sdk/types.js';

const INVOCATION = Symbol('CapabilityInvocation');
const WRITE_PLAN = Symbol('CapabilityWritePlan');

export type PageCapabilityInvocation = {
  readonly [INVOCATION]: true;
  readonly kind: 'page';
  readonly capability: InstalledPageCapability;
  readonly operation: PageCapabilityOperation;
  readonly input: JsonValue;
};

export type DomainCapabilityInvocation = {
  readonly [INVOCATION]: true;
  readonly kind: 'domain';
  readonly capability: InstalledDomainCapability;
  readonly operation: DomainCapabilityOperation;
  readonly input: JsonValue;
};

/** Host 已按当前插件定义校验并绑定的 Page/Domain 调用。 */
export type CapabilityInvocation = PageCapabilityInvocation | DomainCapabilityInvocation;

/** Host 绑定到唯一 Page 插件实现的通用写计划。 */
export type CapabilityWritePlan = PreparedCapabilityWrite & {
  readonly [WRITE_PLAN]: true;
  readonly capability: InstalledPageCapability;
  readonly operation: PageCapabilityOperation;
};

export type CapabilityInvocationResult =
  | { readonly ok: true; readonly invocation: CapabilityInvocation }
  | { readonly ok: false; readonly message: string };

/**
 * Capability Host 的调用绑定与分发器。
 *
 * @remarks Page 实现只能经受限浏览器端口运行；Domain 实现的接口不接收浏览器端口或凭证。
 * 复合写计划必须再次回到 Gate，只有 Gate 能把单次凭证交给对应 Page 插件。
 */
export class CapabilityRuntime {
  constructor(private readonly channel: Channel) {}

  async isActive(
    capability: InstalledPageCapability,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const operation = capability.operations.find(
      (candidate) => candidate.name === capability.activation.probeOperation,
    );
    if (!operation || operation.effect !== 'read') return false;
    const outcome = await capability.implementation.executeRead(
      this.channel,
      operation,
      {},
      signal,
    );
    return pageProgramEvidence(outcome, capability.activation.assertions) !== undefined;
  }

  resolve(
    capability: InstalledCapability,
    toolName: string,
    rawArguments: string,
  ): CapabilityInvocationResult {
    const input = parseArguments(rawArguments);
    if (!input.ok) return input;
    return this.bind(capability, toolName, input.value);
  }

  /** 解析统一入口的 operation input，并立即按当前插件 schema 校验。 */
  resolveOperation(
    capability: InstalledCapability,
    operationName: string,
    rawArguments: string,
  ): CapabilityInvocationResult {
    const input = parseArguments(rawArguments);
    if (!input.ok) return input;
    return this.bindOperation(capability, operationName, input.value);
  }

  /** 将已规范化并持久化的 JSON 输入重新绑定到当前可信插件。 */
  bind(
    capability: InstalledCapability,
    toolName: string,
    input: JsonValue,
  ): CapabilityInvocationResult {
    const operation = capability.operations.find((candidate) => candidate.tool.name === toolName);
    if (!operation) {
      return { ok: false, message: `Capability ${capability.id} does not provide ${toolName}.` };
    }
    return this.bindResolvedOperation(capability, operation, input);
  }

  /** 按插件内部稳定 operation 名绑定，不注册插件私有系统工具。 */
  bindOperation(
    capability: InstalledCapability,
    operationName: string,
    input: JsonValue,
  ): CapabilityInvocationResult {
    const operation = capability.operations.find((candidate) => candidate.name === operationName);
    if (!operation) {
      return {
        ok: false,
        message: `Capability ${capability.id} does not provide operation ${operationName}.`,
      };
    }
    return this.bindResolvedOperation(capability, operation, input);
  }

  async executeRead(
    invocation: CapabilityInvocation,
    signal?: AbortSignal,
  ): Promise<ChannelOutcome> {
    if (!invocation[INVOCATION] || invocation.operation.effect !== 'read') {
      return { kind: 'refused', message: 'This capability operation is not a runnable read.' };
    }
    return invocation.kind === 'page'
      ? invocation.capability.implementation.executeRead(
          this.channel,
          invocation.operation,
          invocation.input,
          signal,
        )
      : invocation.capability.implementation.executeRead(
          invocation.operation,
          invocation.input,
          signal,
        );
  }

  /** Page 插件只读生成稳定写清单；Domain 调用在类型与运行时都不能进入此路径。 */
  async prepareCompositeWrite(
    invocation: CapabilityInvocation,
    signal?: AbortSignal,
  ): Promise<{ ok: true; plan: CapabilityWritePlan } | { ok: false; message: string }> {
    if (
      !invocation[INVOCATION]
      || invocation.kind !== 'page'
      || invocation.operation.effect !== 'composite-write'
    ) {
      return { ok: false, message: 'This capability operation is not a supported composite write.' };
    }
    const prepared = await invocation.capability.implementation.prepareWrite(
      this.channel,
      invocation.operation,
      invocation.input,
      signal,
    );
    if (!prepared.ok) return prepared;
    return {
      ok: true,
      plan: Object.freeze({
        ...prepared.plan,
        [WRITE_PLAN]: true as const,
        capability: invocation.capability,
        operation: invocation.operation,
      }),
    };
  }

  /** Gate 将单次批准凭证交回生成该计划的 Page 插件并执行回读。 */
  async applyCompositeWrite(
    plan: CapabilityWritePlan,
    credential: ApprovalCredential,
    signal?: AbortSignal,
  ): Promise<VerifiedChannelOutcome> {
    if (!plan[WRITE_PLAN]) {
      return { kind: 'refused', message: 'Invalid capability write manifest.' };
    }
    return plan.capability.implementation.applyWrite(this.channel, plan, credential, signal);
  }

  private bindResolvedOperation(
    capability: InstalledCapability,
    operation: CapabilityOperation,
    input: JsonValue,
  ): CapabilityInvocationResult {
    const validation = validateJsonSchema(input, operation.tool.parameters, 'arguments');
    if (validation) return { ok: false, message: validation };
    if (capability.kind === 'page') {
      const pageOperation = capability.operations.find((candidate) => candidate.name === operation.name);
      if (!pageOperation) return { ok: false, message: 'The page capability operation is unavailable.' };
      return {
        ok: true,
        invocation: Object.freeze({
          [INVOCATION]: true as const,
          kind: 'page' as const,
          capability,
          operation: pageOperation,
          input,
        }),
      };
    }
    const domainOperation = capability.operations.find((candidate) => candidate.name === operation.name);
    if (!domainOperation) return { ok: false, message: 'The domain capability operation is unavailable.' };
    return {
      ok: true,
      invocation: Object.freeze({
        [INVOCATION]: true as const,
        kind: 'domain' as const,
        capability,
        operation: domainOperation,
        input,
      }),
    };
  }
}

function parseArguments(rawArguments: string):
  | { ok: true; value: JsonValue }
  | { ok: false; message: string } {
  try {
    return { ok: true, value: jsonValue(JSON.parse(rawArguments || '{}')) };
  } catch {
    return { ok: false, message: 'Those capability arguments were not valid JSON. Send them again.' };
  }
}

function isRecord(value: JsonValue): value is { readonly [key: string]: JsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function jsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(jsonValue);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonValue(item)]));
  }
  throw new Error('not JSON');
}

/** Chat Completions 工具参数所接受的 JSON Schema 子集。 */
function validateJsonSchema(value: JsonValue, schema: JsonValue, path: string): string | undefined {
  if (!isRecord(schema)) return `Capability schema for ${path} is invalid.`;
  const type = schema.type;
  if (typeof type === 'string') {
    const typeError = validateType(value, type, path);
    if (typeError) return typeError;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((candidate) => sameJson(candidate, value))) {
    return `${path} must be one of the supported values.`;
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      return `${path} needs at least ${schema.minItems} items.`;
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      return `${path} allows at most ${schema.maxItems} items.`;
    }
    if (schema.uniqueItems === true && new Set(value.map((item) => JSON.stringify(item))).size !== value.length) {
      return `${path} must not contain duplicates.`;
    }
    if (schema.items !== undefined) {
      for (let index = 0; index < value.length; index++) {
        const error = validateJsonSchema(value[index]!, schema.items, `${path}[${index}]`);
        if (error) return error;
      }
    }
  }
  if (isRecord(value)) {
    const properties = isRecord(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const field of required) {
      if (typeof field === 'string' && !(field in value)) return `${path}.${field} is required.`;
    }
    if (schema.additionalProperties === false) {
      const extra = Object.keys(value).filter((key) => !(key in properties));
      if (extra.length > 0) return `${path} has unsupported fields: ${extra.join(', ')}.`;
    }
    for (const [key, item] of Object.entries(value)) {
      const property = properties[key];
      if (property === undefined) continue;
      const error = validateJsonSchema(item, property, `${path}.${key}`);
      if (error) return error;
    }
  }
  return undefined;
}

function validateType(value: JsonValue, type: string, path: string): string | undefined {
  const valid = type === 'object'
    ? isRecord(value)
    : type === 'array'
      ? Array.isArray(value)
      : type === 'string'
        ? typeof value === 'string'
        : type === 'boolean'
          ? typeof value === 'boolean'
          : type === 'number'
            ? typeof value === 'number'
            : type === 'integer'
              ? typeof value === 'number' && Number.isInteger(value)
              : type === 'null'
                ? value === null
                : false;
  return valid ? undefined : `${path} must be a ${type}.`;
}

function sameJson(left: JsonValue, right: JsonValue): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
