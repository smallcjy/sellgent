import type { Perception, RefIdentity } from './perception.js';
import type { DurableTargetIdentity } from '../session/sessionStore.js';

/**
 * 实时页面中的唯一语义目标。
 *
 * @property ref - 当前 browser process 签发的临时元素引用。
 * @property identity - 与 durable target 完整匹配的实时身份。
 */
export type ResolvedSemanticTarget = {
  ref: string;
  identity: RefIdentity;
};

/** 语义目标无法唯一恢复时的 fail-closed 结果。 */
export type SemanticTargetResolution =
  | { ok: true; target: ResolvedSemanticTarget }
  | { ok: false; reason: string };

/**
 * 仅通过 Perception 在实时页面解析一个 durable target。
 *
 * @remarks
 * 该类型没有 Channel 写能力，也不接收旧 ref。审批恢复和 UNKNOWN reconciliation
 * 共用此边界，避免两条恢复路径产生不同的歧义规则。
 */
export class SemanticTargetResolver {
  constructor(private readonly perception: Perception) {}

  /**
   * 解析一个且仅一个实时目标。
   *
   * @param expected - Action 持久化的 role、name 与可选列身份。
   * @param signal - 实时页面读取的取消信号。
   * @param strict - 是否把 Channel 中断交给上层独立安全窗口重试。
   * @returns 唯一新 ref，或不执行任何写入的失败原因。
   */
  async resolve(
    expected: DurableTargetIdentity,
    signal?: AbortSignal,
    strict = false,
  ): Promise<SemanticTargetResolution> {
    const refs = expected.column === undefined
      ? await this.perception.refMap(signal, strict)
      : await this.perception.refMapWithColumns(signal, strict);
    const matches = [...refs.entries()].filter(([, observed]) => (
      sameSemanticIdentity(expected, observed)
    ));
    if (matches.length !== 1) {
      return {
        ok: false,
        reason: matches.length === 0
          ? 'The approved target is no longer present on the live page.'
          : 'The approved target is ambiguous on the live page.',
      };
    }
    const [ref, identity] = matches[0]!;
    return { ok: true, target: { ref: `@${ref}`, identity } };
  }
}

function sameSemanticIdentity(
  expected: DurableTargetIdentity,
  observed: RefIdentity,
): boolean {
  return expected.role === observed.role
    && expected.name === observed.name
    && (expected.column === undefined || expected.column === observed.column);
}
