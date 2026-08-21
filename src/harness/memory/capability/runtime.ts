import type {
  Channel,
  ChannelOutcome,
  VerifiedChannelOutcome,
} from '../../channel/channel.js';
import type { ApprovalCredential } from '../../gate/credential.js';
import {
  pageProgramEvidence,
  renderCapabilityProgram,
} from './artifact.js';
import type {
  CapabilityOperation,
  InstalledPageCapability,
  JsonValue,
} from './types.js';
import { WindowedTextExecutor, type WindowedTextPlan } from './windowedText.js';

const INVOCATION = Symbol('CapabilityInvocation');

/** 已验证且绑定到当前激活 Capability generation 的操作。 */
export interface CapabilityInvocation {
  readonly [INVOCATION]: true;
  readonly capability: InstalledPageCapability;
  readonly operation: CapabilityOperation;
  readonly input: JsonValue;
}

export type CapabilityInvocationResult =
  | { readonly ok: true; readonly invocation: CapabilityInvocation }
  | { readonly ok: false; readonly message: string };

/**
 * 唯一可将已安装 Capability 页面程序转成浏览器 eval 的运行时。复合写入刻意拆成准备与
 * 应用两个方法，只有 Gate 能用 credential 连接两阶段，Capability 自身无法绕过批准。
 */
export class CapabilityRuntime {
  private readonly windowedText: WindowedTextExecutor;

  constructor(private readonly channel: Channel) {
    this.windowedText = new WindowedTextExecutor(channel);
  }

  async isActive(
    capability: InstalledPageCapability,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const operation = capability.operations.find(
      (candidate) => candidate.name === capability.activation.probeOperation,
    );
    if (!operation || operation.effect !== 'read' || !operation.program) return false;
    const outcome: ChannelOutcome = {
      kind: 'ran',
      verbClass: 'read',
      result: await this.channel.runFixedProgram(capability.program(operation.program), signal),
    };
    return pageProgramEvidence(outcome, capability.activation.assertions) !== undefined;
  }

  resolve(
    capability: InstalledPageCapability,
    toolName: string,
    rawArguments: string,
  ): CapabilityInvocationResult {
    let input: JsonValue;
    try {
      input = jsonValue(JSON.parse(rawArguments || '{}'));
    } catch {
      return { ok: false, message: 'Those capability arguments were not valid JSON. Send them again.' };
    }
    return this.bind(capability, toolName, input);
  }

  /** 解析通用入口的 operation input，并立即按当前 artifact schema 校验。 */
  resolveOperation(
    capability: InstalledPageCapability,
    operationName: string,
    rawArguments: string,
  ): CapabilityInvocationResult {
    let input: JsonValue;
    try {
      input = jsonValue(JSON.parse(rawArguments || '{}'));
    } catch {
      return { ok: false, message: 'Those capability arguments were not valid JSON. Send them again.' };
    }
    return this.bindOperation(capability, operationName, input);
  }

  /** 将已规范化并持久化的 JSON 输入重新绑定到当前可信 artifact，不再解析模型原文。 */
  bind(
    capability: InstalledPageCapability,
    toolName: string,
    input: JsonValue,
  ): CapabilityInvocationResult {
    const operation = capability.operations.find((candidate) => candidate.tool.name === toolName);
    if (!operation) return { ok: false, message: `Capability ${capability.id} does not provide ${toolName}.` };
    return this.bindResolvedOperation(capability, operation, input);
  }

  /** 通用模型入口按 artifact operation 名绑定，不把私有 operation 工具注册进系统工具面。 */
  bindOperation(
    capability: InstalledPageCapability,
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

  private bindResolvedOperation(
    capability: InstalledPageCapability,
    operation: CapabilityOperation,
    input: JsonValue,
  ): CapabilityInvocationResult {
    const validation = validateJsonSchema(input, operation.tool.parameters, 'arguments');
    if (validation) return { ok: false, message: validation };
    return {
      ok: true,
      invocation: Object.freeze({ [INVOCATION]: true as const, capability, operation, input }),
    };
  }

  async executeRead(
    invocation: CapabilityInvocation,
    signal?: AbortSignal,
  ): Promise<ChannelOutcome> {
    if (!invocation[INVOCATION] || invocation.operation.effect !== 'read' || !invocation.operation.program) {
      return { kind: 'refused', message: 'This capability operation is not a runnable read.' };
    }
    const program = invocation.operation.inputToken
      ? renderCapabilityProgram(
        invocation.capability,
        invocation.operation.program,
        { [invocation.operation.inputToken]: invocation.input },
      )
      : invocation.capability.program(invocation.operation.program);
    return {
      kind: 'ran',
      verbClass: 'read',
      result: await this.channel.runFixedProgram(program, signal),
    };
  }

  /** 读取生成稳定复合写 manifest 所需的全部目标。 */
  async prepareCompositeWrite(
    invocation: CapabilityInvocation,
    signal?: AbortSignal,
  ): Promise<{ ok: true; plan: WindowedTextPlan } | { ok: false; message: string }> {
    if (
      !invocation[INVOCATION]
      || invocation.operation.effect !== 'composite-write'
      || !invocation.operation.windowedText
    ) {
      return { ok: false, message: 'This capability operation is not a supported composite write.' };
    }
    return this.windowedText.prepare(
      invocation.capability,
      invocation.operation.name,
      invocation.operation.windowedText,
      invocation.input,
      signal,
    );
  }

  /** 应用已批准 manifest，并执行 artifact 定义的回读。 */
  async applyCompositeWrite(
    plan: WindowedTextPlan,
    credential: ApprovalCredential,
    signal?: AbortSignal,
  ): Promise<VerifiedChannelOutcome> {
    return this.windowedText.apply(plan, credential, signal);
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
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) return `${path} needs at least ${schema.minItems} items.`;
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) return `${path} allows at most ${schema.maxItems} items.`;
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
