import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { load } from 'js-yaml';
import type { ChannelOutcome } from '../../channel/channel.js';
import { getBaseDir } from '../../../runtime/env/baseDir.js';
import type {
  CapabilityAssertion,
  CapabilityExperience,
  CapabilityLoadDiagnosticCode,
  CapabilityOperation,
  CapabilityTool,
  CapabilityVerification,
  InstalledPageCapability,
  JsonObject,
  JsonValue,
  WindowedTextRuntime,
} from './types.js';

type CapabilityFrontmatter = {
  id: string;
  description: string;
  activation: InstalledPageCapability['activation'];
  operations: readonly CapabilityOperation[];
  verifications: readonly CapabilityVerification[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Capability frontmatter requires a non-empty ${field}.`);
  }
  return value.trim();
}

function programInputToken(value: unknown, field: string): string {
  const token = requiredString(value, field);
  if (!/^__SELLGENT_[A-Z0-9_]+__$/.test(token)) {
    throw new Error(`Capability frontmatter ${field} must be a reserved __SELLGENT_*__ placeholder.`);
  }
  return token;
}

function requiredStrings(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`Capability frontmatter requires a non-empty ${field} list.`);
  }
  return value.map((item, index) => requiredString(item, `${field}[${index}]`));
}

function jsonValue(value: unknown, field: string): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map((item, index) => jsonValue(item, `${field}[${index}]`));
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonValue(item, `${field}.${key}`)]));
  }
  throw new Error(`Capability frontmatter ${field} must be JSON-compatible.`);
}

function jsonObject(value: unknown, field: string): JsonObject {
  const parsed = jsonValue(value, field);
  if (!isRecord(parsed)) throw new Error(`Capability frontmatter ${field} must be an object.`);
  return parsed;
}

function pointer(value: unknown, field: string): string {
  const result = requiredString(value, field);
  if (!result.startsWith('/')) throw new Error(`Capability frontmatter ${field} must be a JSON Pointer.`);
  return result;
}

function assertions(value: unknown, field: string): readonly CapabilityAssertion[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`Capability frontmatter requires a non-empty ${field} list.`);
  }
  return value.map((raw, index) => {
    if (!isRecord(raw)) throw new Error(`${field}[${index}] must be a mapping.`);
    const equals = raw.equals;
    const equalsPointer = raw.equalsPointer;
    if ((equals === undefined) === (equalsPointer === undefined)) {
      throw new Error(`${field}[${index}] must contain exactly one of equals or equalsPointer.`);
    }
    if (equals !== undefined) {
      const expected = jsonValue(equals, `${field}[${index}].equals`);
      if (typeof expected === 'object' && expected !== null) {
        throw new Error(`${field}[${index}].equals must be a JSON primitive.`);
      }
      return { pointer: pointer(raw.pointer, `${field}[${index}].pointer`), equals: expected };
    }
    return {
      pointer: pointer(raw.pointer, `${field}[${index}].pointer`),
      equalsPointer: pointer(equalsPointer, `${field}[${index}].equalsPointer`),
    };
  });
}

function factPointers(value: unknown, field: string): Readonly<Record<string, string>> {
  if (!isRecord(value) || Object.keys(value).length === 0) {
    throw new Error(`Capability frontmatter requires a non-empty ${field} mapping.`);
  }
  return Object.fromEntries(Object.entries(value).map(([name, location]) => [
    requiredString(name, `${field} key`),
    pointer(location, `${field}.${name}`),
  ]));
}

function tool(value: unknown, field: string): CapabilityTool {
  if (!isRecord(value)) throw new Error(`Capability frontmatter ${field} must be a mapping.`);
  return {
    name: requiredString(value.name, `${field}.name`),
    description: requiredString(value.description, `${field}.description`),
    parameters: jsonObject(value.parameters, `${field}.parameters`),
  };
}

function windowedTextRuntime(value: unknown, field: string): WindowedTextRuntime {
  if (!isRecord(value) || requiredString(value.kind, `${field}.kind`) !== 'windowed-text') {
    throw new Error(`Composite write capability operation must use ${field}.kind windowed-text.`);
  }
  const input = value.input;
  if (!isRecord(input)) {
    throw new Error(`Capability frontmatter requires ${field}.input.`);
  }
  const rawUniform = input.uniform ?? {};
  if (!isRecord(rawUniform)) {
    throw new Error(`Capability frontmatter ${field}.input.uniform must be a mapping.`);
  }
  const uniform = Object.fromEntries(Object.entries(rawUniform).map(([name, raw]) => {
    if (!isRecord(raw)) throw new Error(`${field}.input.uniform.${name} must be a mapping.`);
    const slots = raw.slots;
    if (!Number.isInteger(slots) || (slots as number) < 1) {
      throw new Error(`${field}.input.uniform.${name}.slots must be a positive integer.`);
    }
    return [requiredString(name, `${field}.input.uniform key`), {
      column: requiredString(raw.column, `${field}.input.uniform.${name}.column`),
      slots: slots as number,
    }];
  }));
  const rawCollection = input.collection;
  const collection = rawCollection === undefined
    ? undefined
    : (() => {
      if (!isRecord(rawCollection)) {
        throw new Error(`Capability frontmatter ${field}.input.collection must be a mapping.`);
      }
      return {
        field: requiredString(rawCollection.field, `${field}.input.collection.field`),
        row: requiredString(rawCollection.row, `${field}.input.collection.row`),
        column: requiredString(rawCollection.column, `${field}.input.collection.column`),
      };
    })();
  if (Object.keys(uniform).length === 0 && !collection) {
    throw new Error(`Capability frontmatter requires ${field}.input.uniform entries or one collection adapter.`);
  }
  const rawContext = value.context;
  const context = rawContext === undefined
    ? undefined
    : (() => {
      if (!isRecord(rawContext)) {
        throw new Error(`Capability frontmatter ${field}.context must be a mapping.`);
      }
      return {
        token: programInputToken(rawContext.token, `${field}.context.token`),
        value: jsonValue(rawContext.value, `${field}.context.value`),
      };
    })();
  return {
    kind: 'windowed-text',
    scan: requiredString(value.scan, `${field}.scan`),
    scroll: requiredString(value.scroll, `${field}.scroll`),
    seek: requiredString(value.seek, `${field}.seek`),
    text: requiredString(value.text, `${field}.text`),
    uniform,
    ...(collection ? { collection } : {}),
    ...(context ? { context } : {}),
  };
}

/**
 * 将 CAPABILITY.md 的 YAML 边界收窄为运行时支持的声明式协议。
 * 操作名、tool 名、程序类型、JSON Pointer 和 verification 在加载期一次性校验，
 * 使后续执行不必信任未经验证的 artifact 结构。
 */
function parseFrontmatter(content: string): { frontmatter: CapabilityFrontmatter; prompt: string } {
  const match = /^---\r?\n([\s\S]+?)\r?\n---\r?\n?/.exec(content);
  if (!match) throw new Error('Capability must start with YAML frontmatter.');

  const raw = load(match[1]);
  if (!isRecord(raw)) throw new Error('Capability frontmatter must be a mapping.');

  const activation = raw.activation;
  if (!isRecord(activation)) throw new Error('Capability frontmatter requires activation.');
  const probe = activation.probe;
  if (!isRecord(probe)) throw new Error('Capability frontmatter requires activation.probe.');

  const rawOperations = raw.operations;
  if (!Array.isArray(rawOperations) || rawOperations.length === 0) {
    throw new Error('Capability frontmatter requires at least one operation.');
  }
  const names = new Set<string>();
  const tools = new Set<string>();
  const operations = rawOperations.map((rawOperation, index): CapabilityOperation => {
    if (!isRecord(rawOperation)) throw new Error(`operations[${index}] must be a mapping.`);
    const name = requiredString(rawOperation.name, `operations[${index}].name`);
    if (names.has(name)) throw new Error(`Capability operation name is duplicated: ${name}.`);
    names.add(name);
    const effect = requiredString(rawOperation.effect, `operations[${index}].effect`);
    if (effect !== 'read' && effect !== 'composite-write') {
      throw new Error(`Capability operation ${name} must declare read or composite-write effect.`);
    }
    const toolDefinition = tool(rawOperation.tool, `operations[${index}].tool`);
    if (tools.has(toolDefinition.name)) throw new Error(`Capability operation tool is duplicated: ${toolDefinition.name}.`);
    tools.add(toolDefinition.name);
    const runtime = rawOperation.runtime;
    const readProgram = effect === 'read'
      ? (() => {
        if (!isRecord(runtime) || requiredString(runtime.kind, `operations[${index}].runtime.kind`) !== 'page-program') {
          throw new Error(`Read capability operation ${name} must use one page-program runtime.`);
        }
        return requiredString(runtime.program, `operations[${index}].runtime.program`);
      })()
      : undefined;
    const inputToken = effect === 'read' && isRecord(runtime) && runtime.inputToken !== undefined
      ? programInputToken(runtime.inputToken, `operations[${index}].runtime.inputToken`)
      : undefined;
    const writeRuntime = effect === 'composite-write'
      ? windowedTextRuntime(runtime, `operations[${index}].runtime`)
      : undefined;
    const programs: readonly string[] = effect === 'read'
      ? readProgram ? [readProgram] : (() => { throw new Error(`Read capability operation ${name} has no program.`); })()
      : writeRuntime ? [writeRuntime.scan, writeRuntime.scroll, writeRuntime.seek, writeRuntime.text] : [];
    return {
      name,
      tool: toolDefinition,
      effect,
      ...(readProgram ? { program: readProgram } : {}),
      ...(inputToken ? { inputToken } : {}),
      ...(writeRuntime ? { windowedText: writeRuntime } : {}),
      programs,
      progress: requiredString(rawOperation.progress, `operations[${index}].progress`),
    };
  });

  const probeOperation = requiredString(probe.operation, 'activation.probe.operation');
  if (!names.has(probeOperation)) {
    throw new Error(`Capability activation probe refers to unknown operation: ${probeOperation}.`);
  }
  if (operations.find((operation) => operation.name === probeOperation)?.inputToken) {
    throw new Error('Capability activation probe cannot require tool arguments.');
  }
  const rawVerifications = raw.verification ?? [];
  if (!Array.isArray(rawVerifications)) {
    throw new Error('Capability verification must be a list.');
  }
  const verifiedOperations = new Set<string>();
  const verifications = rawVerifications.map((rawVerification, index): CapabilityVerification => {
    if (!isRecord(rawVerification)) throw new Error(`verification[${index}] must be a mapping.`);
    const operation = requiredString(rawVerification.operation, `verification[${index}].operation`);
    if (!names.has(operation)) {
      throw new Error(`Capability verification refers to unknown operation: ${operation}.`);
    }
    if (verifiedOperations.has(operation)) {
      throw new Error(`Capability verification is duplicated for operation: ${operation}.`);
    }
    verifiedOperations.add(operation);
    return {
      operation,
      assertions: assertions(rawVerification.assertions, `verification[${index}].assertions`),
      facts: factPointers(rawVerification.facts, `verification[${index}].facts`),
    };
  });

  return {
    frontmatter: {
      id: requiredString(raw.id, 'id'),
      description: requiredString(raw.description, 'description'),
      activation: {
        urlPatterns: requiredStrings(activation.urlPatterns, 'activation.urlPatterns'),
        probeOperation,
        assertions: assertions(probe.assertions, 'activation.probe.assertions'),
      },
      operations,
      verifications,
    },
    prompt: content.slice(match[0].length).trim(),
  };
}

function capabilityFile(dir: string, program: string): string {
  const path = resolve(dir, program);
  const inside = relative(dir, path);
  if (!inside || /^(?:\.\.(?:[/\\]|$))/.test(inside)) {
    throw new Error(`Capability program must stay inside its directory: ${program}.`);
  }
  return path;
}

function matchesUrlPattern(url: string, pattern: string): boolean {
  let page: URL;
  try {
    page = new URL(url);
  } catch {
    return false;
  }
  const candidate = `${page.protocol}//${page.host}${page.pathname}`;
  const expression = pattern
    .split('*')
    .map((part) => part.replace(/[|\\{}()[\]^$+?.]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${expression}$`).test(candidate);
}

export class CapabilityArtifactError extends Error {
  constructor(
    readonly code: CapabilityLoadDiagnosticCode,
    message: string,
  ) {
    super(message);
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function capabilityDigest(parts: readonly string[]): string {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part).update('\0');
  return hash.digest('hex');
}

/**
 * 将一个 Capability 目录加载成不可变运行时对象。CAPABILITY.md 与所有固定程序共同参与
 * fingerprint；程序必须留在自身目录内、通过 JavaScript 语法检查，动态输入位置也必须唯一。
 */
export function loadCapability(dir: string, document: string): InstalledPageCapability {
  let parsed: ReturnType<typeof parseFrontmatter>;
  try {
    parsed = parseFrontmatter(document);
  } catch (error) {
    throw new CapabilityArtifactError('invalid-frontmatter', errorMessage(error));
  }
  const { frontmatter, prompt } = parsed;
  const programs = new Map<string, string>();
  for (const operation of frontmatter.operations) {
    for (const program of operation.programs) {
      if (programs.has(program)) continue;
      let source: string;
      try {
        source = readFileSync(capabilityFile(dir, program), 'utf8');
      } catch (error) {
        throw new CapabilityArtifactError(
          'missing-program',
          `Capability program ${program} could not be read: ${errorMessage(error)}`,
        );
      }
      try {
        Function(source);
      } catch (error) {
        throw new CapabilityArtifactError(
          'invalid-program',
          `Capability program ${program} is not valid JavaScript: ${errorMessage(error)}`,
        );
      }
      programs.set(program, source.trim());
    }
  }
  for (const operation of frontmatter.operations) {
    if (!operation.program || !operation.inputToken) continue;
    const source = programs.get(operation.program)!;
    if (source.split(operation.inputToken).length !== 2) {
      throw new CapabilityArtifactError(
        'invalid-program',
        `Capability program ${operation.program} must contain exactly one ${operation.inputToken} placeholder.`,
      );
    }
  }
  for (const operation of frontmatter.operations) {
    const context = operation.windowedText?.context;
    if (!context) continue;
    for (const program of new Set(operation.programs)) {
      const source = programs.get(program)!;
      if (source.split(context.token).length !== 2) {
        throw new CapabilityArtifactError(
          'invalid-program',
          `Capability program ${program} must contain exactly one ${context.token} placeholder.`,
        );
      }
    }
  }
  const fingerprint = capabilityDigest([
    'CAPABILITY.md',
    document,
    ...[...programs.entries()].sort(([left], [right]) => left.localeCompare(right)).flat(),
  ]);

  return Object.freeze({
    id: frontmatter.id,
    fingerprint,
    version: fingerprint,
    description: frontmatter.description,
    prompt,
    source: 'filesystem' as const,
    activation: frontmatter.activation,
    operations: Object.freeze(frontmatter.operations),
    verifications: Object.freeze(frontmatter.verifications),
    matches: (url: string) => frontmatter.activation.urlPatterns.some((pattern) => matchesUrlPattern(url, pattern)),
    program: (path: string) => {
      const program = programs.get(path);
      if (!program) throw new Error(`Capability ${frontmatter.id} has no program at ${path}.`);
      return program;
    },
  });
}

function outcomeJson(outcome: ChannelOutcome): JsonValue | undefined {
  if (outcome.kind !== 'ran' || outcome.verbClass !== 'read' || outcome.result.exitCode !== 0) return undefined;
  try {
    return jsonValue(JSON.parse(outcome.result.stdout), 'page-program result');
  } catch {
    return undefined;
  }
}

export function atPointer(value: JsonValue, location: string): JsonValue | undefined {
  if (location === '/') return value;
  let current: JsonValue | undefined = value;
  for (const rawPart of location.slice(1).split('/')) {
    const part = rawPart.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(current)) {
      const index = Number(part);
      current = Number.isInteger(index) && index >= 0 ? current[index] : undefined;
    } else if (isRecord(current)) {
      current = current[part];
    } else {
      return undefined;
    }
    if (current === undefined) return undefined;
  }
  return current;
}

export function matchesAssertions(value: JsonValue, expected: readonly CapabilityAssertion[]): boolean {
  return expected.every((assertion) => {
    const actual = atPointer(value, assertion.pointer);
    if (assertion.equalsPointer) return actual === atPointer(value, assertion.equalsPointer);
    return actual === assertion.equals;
  });
}

export function pageProgramEvidence(
  outcome: ChannelOutcome,
  expected: readonly CapabilityAssertion[],
): JsonValue | undefined {
  const value = outcomeJson(outcome);
  if (value === undefined) return undefined;
  return pageProgramCandidates(value).find((candidate) => matchesAssertions(candidate, expected));
}

/** agent-browser 可能为 eval 结果增加包装层，或把 JSON 再编码为字符串。 */
function pageProgramCandidates(value: JsonValue, seen = new Set<JsonValue>()): readonly JsonValue[] {
  if (seen.has(value)) return [];
  seen.add(value);
  const candidates: JsonValue[] = [value];
  if (typeof value === 'string') {
    try {
      candidates.push(...pageProgramCandidates(jsonValue(JSON.parse(value), 'nested page-program result'), seen));
    } catch {
      // 普通非 JSON 字符串也是合法页面程序结果，解析失败不等于执行失败。
    }
  } else if (isRecord(value)) {
    for (const key of ['data', 'result', 'value']) {
      const nested = value[key];
      if (nested !== undefined) candidates.push(...pageProgramCandidates(nested, seen));
    }
  }
  return candidates;
}

/**
 * 将已完成操作转换为紧凑、可外部验证的经验记录。验证只消费页面程序的实际 outcome，
 * 不读取模型自述，因此模型声称“已完成”本身永远不能成为经验事实。
 */
export function evaluateCapabilityOperation(
  capability: Pick<
    InstalledPageCapability,
    'id' | 'fingerprint' | 'source' | 'verifications'
  >,
  operation: string,
  outcome: ChannelOutcome,
): CapabilityExperience | undefined {
  const verification = capability.verifications.find(
    (candidate) => candidate.operation === operation,
  );
  if (!verification) return undefined;
  const value = pageProgramEvidence(outcome, verification.assertions);
  if (!value) return undefined;
  const facts = Object.fromEntries(Object.entries(verification.facts).map(([name, location]) => [
    name,
    atPointer(value, location) ?? null,
  ]));
  return {
    recordType: 'capability_experience',
    timestamp: new Date().toISOString(),
    capability: {
      id: capability.id,
      fingerprint: capability.fingerprint,
      source: capability.source,
    },
    verification: {
      operation,
      facts,
      wrote: false,
    },
  };
}

/** 将已验证程序性经验追加到 artifact 之外；安装内容保持不可变，运行经验可独立演进。 */
export async function appendCapabilityExperience(experience: CapabilityExperience): Promise<void> {
  const filePath = join(getBaseDir(), 'memory', 'capability-experience.jsonl');
  await mkdir(dirname(filePath), { recursive: true });
  await appendFile(filePath, JSON.stringify(experience) + '\n', 'utf8');
}

/**
 * 将确定性代码提供的值以 JSON literal 填入已安装固定程序。每个 token 必须恰好出现一次，
 * 避免遗漏替换或同一输入意外控制多个程序位置。
 */
export function renderCapabilityProgram(
  capability: InstalledPageCapability,
  path: string,
  values: Readonly<Record<string, unknown>>,
): string {
  let result = capability.program(path);
  for (const [token, value] of Object.entries(values)) {
    if (result.split(token).length !== 2) {
      throw new Error(`Capability program must contain exactly one ${token} placeholder.`);
    }
    result = result.replace(token, JSON.stringify(value));
  }
  return result;
}
