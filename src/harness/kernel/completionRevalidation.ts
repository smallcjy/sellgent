import type { ActionExpectedEffectVerifier } from '../durable/actionEffect.js';
import { completionEffectFrontier } from '../durable/completionFrontier.js';
import type {
  CompletionWitnessInput,
  DurableTaskEvidence,
} from '../durable/completionState.js';
import { durableFactDigest } from '../durable/effectContract.js';
import { normalizeProgressFact } from '../durable/progressState.js';
import type { Observation } from '../perception/perception.js';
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
    evidence: readonly DurableTaskEvidence[],
    signal?: AbortSignal,
  ): Promise<CompletionRevalidationResult> {
    if (evidence.length === 0) {
      return rejected('Completion was rejected because no task evidence was supplied.');
    }
    const urlBefore = await this.perception.currentUrl(signal);
    if (!urlBefore) {
      return rejected('Completion was rejected because the live page URL could not be read.');
    }

    const urlDigest = durableFactDigest(urlBefore);
    const replayOrder = [...evidence].sort((left, right) => (
      Number(left.command?.[0] === 'snapshot') - Number(right.command?.[0] === 'snapshot')
    ));
    for (const item of replayOrder) {
      if (item.urlDigest !== urlDigest) {
        return rejected(
          `Completion was rejected because task evidence ${item.id} belongs to a different live page.`,
        );
      }
      if (item.kind === 'browser_observation') {
        if (!item.command) {
          return rejected(`Completion was rejected because task evidence ${item.id} has no read contract.`);
        }
        const observation = await this.perception.taskEvidenceRead(item.command, signal);
        const digest = durableFactDigest(normalizeProgressFact(renderObservation(observation)));
        if (digest !== item.observationDigest) {
          return rejected(
            `Completion was rejected because task evidence ${item.id} no longer matches the live observation.`,
          );
        }
      }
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

    const structureDigest = durableFactDigest(normalizeProgressFact(structure.text));
    const staleEvidence = evidence.find((item) => item.structureDigest !== structureDigest);
    if (staleEvidence) {
      return rejected(
        `Completion was rejected because task evidence ${staleEvidence.id} predates the live page structure.`,
      );
    }

    return {
      status: 'verified',
      witness: {
        urlDigest: durableFactDigest(urlAfter),
        structureDigest,
        actionIds: frontier.map((action) => action.id),
        evidenceIds: evidence.map((item) => item.id),
      },
    };
  }
}

function renderObservation(observation: Observation): string {
  const parts: string[] = [];
  if (observation.text.trim()) parts.push(observation.text.trimEnd());
  if (observation.errorText?.trim()) parts.push(observation.errorText.trimEnd());
  if (parts.length === 0) parts.push('(the command produced no output)');
  if (observation.exitCode !== 0 && observation.exitCode !== null) {
    parts.push(`(exit code ${observation.exitCode})`);
  }
  return parts.join('\n');
}

function rejected(reason: string): CompletionRevalidationResult {
  return { status: 'rejected', reason };
}
