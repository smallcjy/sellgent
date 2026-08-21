import { createHash } from 'node:crypto';
import type { JsonValue } from '../memory/capability/types.js';

/** 重启后只读对账可使用的非敏感效果契约。 */
export type DurableEffectContract =
  | { kind: 'fill_value'; expectedValueDigest: string }
  | {
      kind: 'value_equals';
      expectedBeforeDigest: string;
      expectedAfterDigest: string;
    }
  | {
      kind: 'checked_equals';
      expectedBefore: boolean;
      expectedAfter: boolean;
    }
  | {
      kind: 'expanded_equals';
      expectedBefore: boolean;
      expectedAfter: boolean;
    }
  | {
      kind: 'url_equals';
      expectedBeforeDigest: string;
      expectedAfterDigest: string;
    }
  | {
      kind: 'capability_manifest';
      capabilityId: string;
      fingerprint: string;
      operationName: string;
      input: JsonValue;
      targetIds: string[];
      expectedBeforeDigest: string;
      expectedAfterDigest: string;
    }
  | { kind: 'unsupported'; reason?: string };

/** Gate 实时效果转换为非敏感 durable contract 所需的最小结构。 */
export type DurableEffectSource =
  | { kind: 'value_equals'; expectedBefore: unknown; expectedAfter: unknown }
  | { kind: 'checked_equals'; expectedBefore: boolean; expectedAfter: boolean }
  | { kind: 'expanded_equals'; expectedBefore: boolean; expectedAfter: boolean }
  | { kind: 'url_equals'; expectedBefore: string; expectedAfter: string }
  | {
      kind: 'capability_manifest';
      capabilityId: string;
      fingerprint: string;
      operationName: string;
      input: JsonValue;
      targetIds: string[];
      expectedBefore: string;
      expectedAfter: string;
    }
  | { kind: 'unsupported'; reason?: string };

/** Durable Action 的语义摘要输入；字段顺序由实现固定，不能传入任意对象。 */
export type DurableIntentDigestInput = {
  verb: string;
  pageDigest: string;
  target?: { role: string; name: string; column?: string };
  effect: DurableEffectContract;
};

/**
 * 将 Gate 的实时效果事实转换为 Run State 可保存的摘要契约。
 *
 * @param effect - 仍可包含明文 before/after 的进程内效果。
 * @param targetPresent - 是否已经建立不依赖 ref 的语义目标。
 * @returns 不含明文值、可同时用于 intent commit 和恢复校验的效果契约。
 */
export function durableEffectContract(
  effect: DurableEffectSource,
  targetPresent: boolean,
): DurableEffectContract {
  if (effect.kind === 'capability_manifest') {
    return {
      kind: effect.kind,
      capabilityId: effect.capabilityId,
      fingerprint: effect.fingerprint,
      operationName: effect.operationName,
      input: effect.input,
      targetIds: [...effect.targetIds],
      expectedBeforeDigest: durableFactDigest(effect.expectedBefore),
      expectedAfterDigest: durableFactDigest(effect.expectedAfter),
    };
  }
  if (!targetPresent) {
    return { kind: 'unsupported', reason: 'missing_target_identity' };
  }
  switch (effect.kind) {
    case 'value_equals':
      return {
        kind: 'value_equals',
        expectedBeforeDigest: durableFactDigest(effect.expectedBefore),
        expectedAfterDigest: durableFactDigest(effect.expectedAfter),
      };
    case 'checked_equals':
      return {
        kind: 'checked_equals',
        expectedBefore: effect.expectedBefore,
        expectedAfter: effect.expectedAfter,
      };
    case 'expanded_equals':
      return {
        kind: 'expanded_equals',
        expectedBefore: effect.expectedBefore,
        expectedAfter: effect.expectedAfter,
      };
    case 'url_equals':
      return {
        kind: 'url_equals',
        expectedBeforeDigest: durableFactDigest(effect.expectedBefore),
        expectedAfterDigest: durableFactDigest(effect.expectedAfter),
      };
    case 'unsupported':
      return { kind: 'unsupported', ...(effect.reason ? { reason: effect.reason } : {}) };
  }
}

/**
 * 生成不含明文事实的稳定摘要。
 *
 * @param value - 写入时或对账时的事实值。
 * @returns 规范化字符串的 SHA-256 十六进制摘要。
 * @remarks 写入与恢复比较必须共同调用该函数，避免规范化规则漂移。
 */
export function durableFactDigest(value: unknown): string {
  const normalized = value === null || value === undefined ? '' : String(value).trim();
  return createHash('sha256').update(normalized).digest('hex');
}

/**
 * 绑定写动词、页面、语义目标和效果契约，供 Run State 与恢复审计交叉核对。
 *
 * @remarks purpose 和浏览器 ref 不参与摘要：前者不是执行语义，后者不能跨进程复用。
 */
export function durableIntentDigest(input: DurableIntentDigestInput): string {
  const canonical = {
    verb: input.verb,
    pageDigest: input.pageDigest,
    target: input.target
      ? {
          role: input.target.role,
          name: input.target.name,
          column: input.target.column ?? null,
        }
      : null,
    effect: canonicalEffect(input.effect),
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/** unsupported 没有可证明的 expected-after，不能生成成功对账审计。 */
export function isReconcilableEffect(
  effect: DurableEffectContract,
): effect is Exclude<DurableEffectContract, { kind: 'unsupported' }> {
  return effect.kind !== 'unsupported';
}

function canonicalEffect(effect: DurableEffectContract): object {
  switch (effect.kind) {
    case 'fill_value':
      return { kind: effect.kind, expectedValueDigest: effect.expectedValueDigest };
    case 'value_equals':
      return {
        kind: effect.kind,
        expectedBeforeDigest: effect.expectedBeforeDigest,
        expectedAfterDigest: effect.expectedAfterDigest,
      };
    case 'checked_equals':
      return {
        kind: effect.kind,
        expectedBefore: effect.expectedBefore,
        expectedAfter: effect.expectedAfter,
      };
    case 'expanded_equals':
      return {
        kind: effect.kind,
        expectedBefore: effect.expectedBefore,
        expectedAfter: effect.expectedAfter,
      };
    case 'url_equals':
      return {
        kind: effect.kind,
        expectedBeforeDigest: effect.expectedBeforeDigest,
        expectedAfterDigest: effect.expectedAfterDigest,
      };
    case 'capability_manifest':
      return {
        kind: effect.kind,
        capabilityId: effect.capabilityId,
        fingerprint: effect.fingerprint,
        operationName: effect.operationName,
        input: effect.input,
        targetIds: [...effect.targetIds],
        expectedBeforeDigest: effect.expectedBeforeDigest,
        expectedAfterDigest: effect.expectedAfterDigest,
      };
    case 'unsupported':
      return { kind: effect.kind, reason: effect.reason ?? null };
  }
}
