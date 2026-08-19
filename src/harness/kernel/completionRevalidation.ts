import type { ActionExpectedEffectVerifier } from '../durable/actionEffect.js';
import { completionEffectFrontier } from '../durable/completionFrontier.js';
import type { CompletionWitnessInput } from '../durable/completionState.js';
import { durableFactDigest } from '../durable/effectContract.js';
import type { Perception } from '../perception/perception.js';
import type { DurableRun } from '../session/sessionStore.js';

/** 浏览器只读 revalidation 的结果；失败原因可直接反馈给下一模型轮次。 */
export type CompletionRevalidationResult =
  | { status: 'verified'; witness: CompletionWitnessInput }
  | { status: 'rejected'; reason: string };

/**
 * 在 `done` 决议前读取实时页面并验证最终效果 frontier。
 *
 * @remarks
 * 该类型只依赖 Perception 与 expected-after verifier，没有 Channel 写能力。页面 URL 在
 * 效果检查前后必须一致；持久层只接收 URL/structure 摘要和稳定 Action ID，不接收页面
 * 明文、临时 ref 或旧 approval credential。
 */
export class BrowserCompletionRevalidator {
  constructor(
    private readonly perception: Perception,
    private readonly effects: ActionExpectedEffectVerifier,
  ) {}

  /** 生成当前 owner 可提交的实时完成 witness，或保守拒绝候选。 */
  async inspect(
    run: DurableRun,
    signal?: AbortSignal,
  ): Promise<CompletionRevalidationResult> {
    const urlBefore = await this.perception.currentUrl(signal);
    if (!urlBefore) {
      return rejected('Completion was rejected because the live page URL could not be read.');
    }

    const frontier = completionEffectFrontier(run);
    for (const action of frontier) {
      const result = await this.effects.verifyExpectedAfter(action, signal);
      if (result.status !== 'verified') {
        return rejected(
          `Completion was rejected because Action ${action.id} no longer matches its expected effect: ${result.content}`,
        );
      }
    }

    const structure = await this.perception.structure(signal);
    if (structure.exitCode !== 0) {
      return rejected('Completion was rejected because the live page structure could not be read.');
    }
    const urlAfter = await this.perception.currentUrl(signal);
    if (!urlAfter || urlAfter !== urlBefore) {
      return rejected('Completion was rejected because the page changed during final revalidation.');
    }

    return {
      status: 'verified',
      witness: {
        urlDigest: durableFactDigest(urlAfter),
        structureDigest: durableFactDigest(structure.text),
        actionIds: frontier.map((action) => action.id),
      },
    };
  }
}

function rejected(reason: string): CompletionRevalidationResult {
  return { status: 'rejected', reason };
}
