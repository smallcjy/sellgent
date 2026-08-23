import type { ChannelOutcome } from '../../channel/channel.js';
import type {
  CapabilityAssertion,
  JsonValue,
} from './types.js';

/** 将未知值收窄为可持久化的 JSON 值。 */
export function toJsonValue(value: unknown, field = 'value'): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    return value.map((item, index) => toJsonValue(item, `${field}[${index}]`));
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key,
      toJsonValue(item, `${field}.${key}`),
    ]));
  }
  throw new Error(`${field} must be JSON-compatible.`);
}

/** 从 JSON 值读取一个 RFC 6901 风格的 pointer。 */
export function atPointer(value: JsonValue, location: string): JsonValue | undefined {
  if (location === '/') return value;
  let current: JsonValue | undefined = value;
  for (const rawPart of location.slice(1).split('/')) {
    const part = rawPart.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(current)) {
      const index = Number(part);
      current = Number.isInteger(index) && index >= 0 ? current[index] : undefined;
    } else if (isJsonObject(current)) {
      current = current[part];
    } else {
      return undefined;
    }
    if (current === undefined) return undefined;
  }
  return current;
}

/** 以确定性 pointer 比较验证插件产生的 JSON 事实。 */
export function matchesAssertions(
  value: JsonValue,
  expected: readonly CapabilityAssertion[],
): boolean {
  return expected.every((assertion) => {
    const actual = atPointer(value, assertion.pointer);
    if (assertion.equalsPointer) return actual === atPointer(value, assertion.equalsPointer);
    return actual === assertion.equals;
  });
}

/** 从成功的只读 Channel 结果中寻找满足断言的插件事实。 */
export function pageProgramEvidence(
  outcome: ChannelOutcome,
  expected: readonly CapabilityAssertion[],
): JsonValue | undefined {
  const value = outcomeJson(outcome);
  if (value === undefined) return undefined;
  return pageProgramCandidates(value).find((candidate) => matchesAssertions(candidate, expected));
}

function outcomeJson(outcome: ChannelOutcome): JsonValue | undefined {
  if (outcome.kind !== 'ran' || outcome.verbClass !== 'read' || outcome.result.exitCode !== 0) {
    return undefined;
  }
  try {
    return toJsonValue(JSON.parse(outcome.result.stdout), 'plugin result');
  } catch {
    return undefined;
  }
}

function pageProgramCandidates(
  value: JsonValue,
  seen = new Set<JsonValue>(),
): readonly JsonValue[] {
  if (seen.has(value)) return [];
  seen.add(value);
  const candidates: JsonValue[] = [value];
  if (typeof value === 'string') {
    try {
      candidates.push(...pageProgramCandidates(
        toJsonValue(JSON.parse(value), 'nested plugin result'),
        seen,
      ));
    } catch {
      return candidates;
    }
  } else if (isJsonObject(value)) {
    for (const key of ['data', 'result', 'value']) {
      const nested = value[key];
      if (nested !== undefined) candidates.push(...pageProgramCandidates(nested, seen));
    }
  }
  return candidates;
}

function isJsonObject(value: JsonValue): value is { readonly [key: string]: JsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
