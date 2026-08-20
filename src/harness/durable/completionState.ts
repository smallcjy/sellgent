import { createHash } from 'node:crypto';

/** Gate 可重复执行、且不会移动页面的浏览器证据命令。 */
const TASK_EVIDENCE_READS = new Set([
  'snapshot',
  'get',
  'is',
]);

/** 一次工具 checkpoint 中可由 Completion Gate 引用的外部任务证据。 */
export type DurableTaskEvidence = {
  id: string;
  kind: 'browser_observation' | 'verified_action';
  round: number;
  toolCallId: string;
  observedAt: string;
  observationDigest: string;
  urlDigest: string;
  structureDigest: string;
  command?: string[];
  actionId?: string;
};

/** ToolDispatcher 提交证据页边界时使用的非持久输入。 */
export type TaskEvidenceInput =
  | {
      kind: 'browser_observation';
      command: string[];
      urlDigest: string;
      structureDigest: string;
    }
  | {
      kind: 'verified_action';
      actionId: string;
      urlDigest: string;
      structureDigest: string;
    };

/** 为外部工具事实生成在指定 Run 中稳定、不可与 Action ID 混淆的证据 ID。 */
export function durableTaskEvidenceId(
  runId: string,
  round: number,
  toolCallId: string,
): string {
  return `${runId}:${round}:${toolCallId}:task-evidence`;
}

/** 模型结果中展示的机器可引用证据标记。 */
export function taskEvidenceMarker(evidenceId: string): string {
  return `[Task evidence ID: ${evidenceId}]`;
}

/** 只有确定性、无导航、无视口副作用的读取才能作为可重放任务证据。 */
export function isTaskEvidenceBrowserCommand(command: readonly string[]): boolean {
  const verb = command[0];
  return Boolean(verb && TASK_EVIDENCE_READS.has(verb));
}

/** Completion Gate 实时只读复核后，由 RunStore 补齐 owner 元数据的页面 witness。 */
export type DurableCompletionWitness = {
  /** 生成 witness 的唯一 Run owner generation；恢复后旧 generation 自动失效。 */
  generation: number;
  /** 只读探查完成并提交 witness 的时间。 */
  observedAt: string;
  /** 探查结束时实时页面 URL 的非敏感摘要。 */
  urlDigest: string;
  /** 同一页面边界下 accessibility structure 的非敏感摘要。 */
  structureDigest: string;
  /** 按最终效果 frontier 顺序验证的稳定 Action ID。 */
  actionIds: string[];
  /** Gate 逐项实时重验证的任务证据 ID。 */
  evidenceIds: string[];
};

/** 浏览器 revalidator 交给 RunStore 的 witness；owner 元数据只能由存储层签发。 */
export type CompletionWitnessInput = Omit<
  DurableCompletionWitness,
  'generation' | 'observedAt'
>;

/** Completion Gate 签发、并与 witness 一同持久化的任务级许可。 */
export type DurableCompletionPermit = {
  digest: string;
  runId: string;
  generation: number;
  candidateId: string;
  outcome: 'done' | 'blocked';
  evidenceIds: string[];
  actionIds: string[];
  witnessDigest?: string;
  issuedAt: string;
};

/** 计算 permit 时冻结的全部事实，不包含本地提交时间。 */
export type CompletionPermitBinding = Omit<DurableCompletionPermit, 'digest' | 'issuedAt'>;

/** Completion permit 对 Run owner、候选、证据、Action 与 witness 的稳定绑定摘要。 */
export function completionPermitDigest(binding: CompletionPermitBinding): string {
  return createHash('sha256').update(JSON.stringify(binding)).digest('hex');
}

/** 实时 witness 的稳定摘要，permit 只保存该摘要以避免重复结构。 */
export function completionWitnessDigest(witness: CompletionWitnessInput): string {
  return createHash('sha256').update(JSON.stringify(witness)).digest('hex');
}

/**
 * 模型提出的任务终止候选；候选本身不是完成事实。
 *
 * @remarks
 * `checking` 是 Run phase 的正交子游标。它存在时不得启动新的模型、工具或浏览器写入。
 * `finish_tool`/`model_response` 仅用于拒绝升级前已落盘的旧候选，新候选只能来自两个
 * 显式控制工具。成功证据、实时 witness 和 permit 都必须由 Gate 与存储层补齐。
 */
export type DurableCompletionState = {
  id: string;
  round: number;
  source: 'complete_task' | 'report_blocked' | 'finish_tool' | 'model_response';
  toolCallId?: string;
  outcome: 'done' | 'blocked';
  summary: string;
  evidenceIds: string[];
  status: 'checking' | 'verified' | 'rejected';
  requestedAt: string;
  resolvedAt?: string;
  reason?: string;
  witness?: DurableCompletionWitness;
  permit?: DurableCompletionPermit;
};

/**
 * 为同一逻辑 completion 候选生成跨进程稳定 ID。
 *
 * @param runId - 持久 Run ID。
 * @param round - 提出候选的模型轮次。
 * @param toolCallId - 显式控制工具的调用 ID；旧隐式候选省略。
 * @returns 不包含模型总结或页面内容的稳定 candidate ID。
 */
export function durableCompletionId(
  runId: string,
  round: number,
  toolCallId?: string,
): string {
  return `${runId}:${round}:completion:${toolCallId ?? 'model'}`;
}
