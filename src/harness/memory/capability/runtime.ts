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

/** A validated operation tied to one active capability generation. */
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
 * The only runtime allowed to turn an installed capability page program into a
 * browser evaluation. Composite writes expose preparation and application as
 * separate methods, so the Gate is the only caller that can bridge them with
 * a credential.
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
    const operation = capability.operations.find((candidate) => candidate.tool.name === toolName);
    if (!operation) return { ok: false, message: `Capability ${capability.id} does not provide ${toolName}.` };

    let input: JsonValue;
    try {
      input = jsonValue(JSON.parse(rawArguments || '{}'));
    } catch {
      return { ok: false, message: 'Those capability arguments were not valid JSON. Send them again.' };
    }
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

  /** Read every target required to create a stable composite-write manifest. */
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

  /** Apply an already approved manifest and perform its artifact-defined readback. */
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

/** The JSON Schema subset accepted by Chat Completions tool parameters. */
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
