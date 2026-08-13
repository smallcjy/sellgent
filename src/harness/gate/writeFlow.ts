import type { Channel, VerifiedChannelOutcome } from '../channel/channel.js';
import type { Perception } from '../perception/perception.js';
import type { PermissionLevel } from '../../runtime/config/config.js';
import type { ApprovalCredential, ApprovalMode, CredentialRequest } from './credential.js';
import {
  askBatchConfirmation,
  askConfirmation,
  type AskFn,
  type ConfirmStrength,
  type WriteIntent,
} from './confirmation.js';
import { validateElementType, findNearbyTextboxes } from './elementTypeValidation.js';
import { judge } from './judge.js';
import { readbackState, readbackTarget } from './readback.js';
import { checkRefFreshness, RefWitness, VALUE_WRITING_VERBS } from './refFreshness.js';
import { classifySensitivity } from './sensitivity.js';

export interface WriteFlowDeps {
  channel: Channel;
  perception: Perception;
  witness: RefWitness;
  ask: AskFn;
  onBeforeAsk: () => void;
  onAutoApproved: (summary: string) => void;
  onCorrection: (correction: string, proposed: string) => void;
  decide: (sensitivity: 'ordinary' | 'sensitive') => {
    ask: boolean;
    strength?: ConfirmStrength;
  };
  permissionLevel: () => PermissionLevel;
  pageDigest: (signal?: AbortSignal) => Promise<string>;
  issueCredential: (request: CredentialRequest) => ApprovalCredential;
}

/**
 * 以一次确认处理一组值写入，但为每条命令保留独立的 credential、执行结果和写后验证。
 * 任一预检在确认前失败则整批不触达页面；执行开始后遇到首个拒绝或验证失败即停止，
 * 已完成的写入不自动回滚，避免在未知页面状态上扩大副作用。
 */
export async function requestBatchWrite(
  deps: WriteFlowDeps,
  commands: ReadonlyArray<readonly string[]>,
  purpose: string | undefined,
  signal?: AbortSignal,
): Promise<VerifiedChannelOutcome[]> {
  if (commands.length === 0) return [];

  // 批量操作只合并人工决策，不合并 credential 绑定：仅允许不会重构 DOM 的值写入，
  // 且每条命令仍单独签发并消费 credential。
  for (const command of commands) {
    const verb = command[0];
    if (!verb || !VALUE_WRITING_VERBS.has(verb)) {
      return [{
        kind: 'refused',
        message:
          `Batch contains non-batchable verb "${verb}". Only fill, type, select, ` +
          `clear, and upload can be batched. Run "${verb}" separately.`,
      }];
    }
  }

  // 展示统一确认卡前先完成全部 freshness、元素类型和 intent 检查，避免后续预检拒绝
  // 让用户面对“部分已批准、部分未检查”的含糊状态。
  const intents: WriteIntent[] = [];
  for (const command of commands) {
    const refusal = await preflightWrite(deps, command, signal);
    if (refusal) return [refusal];

    const probeResult = await probeForIntent(deps.perception, command, undefined, signal);
    if (!probeResult.ok) {
      return [{
        kind: 'refused',
        message: `Could not inspect page before write: ${probeResult.reason}`,
      }];
    }
    intents.push(probeResult.intent);
  }

  const anySensitive = intents.some((intent) => intent.sensitivity?.level === 'sensitive');
  const decision = deps.decide(anySensitive ? 'sensitive' : 'ordinary');
  let approvalMode: ApprovalMode = 'auto';
  if (decision.ask) {
    approvalMode = 'human';
    deps.onBeforeAsk();
    const result = await askBatchConfirmation(intents, purpose, deps.ask, decision.strength!);
    if (result.decision !== 'approved') {
      if (result.correction) deps.onCorrection(result.correction, batchSummary(intents, purpose));
      const correction = result.correction ? ` The user typed: "${result.correction}"` : '';
      return [{
        kind: 'refused',
        reason: 'not_approved',
        message:
          'The user did not approve this batch, so the page was not touched. ' +
          (correction
            ? `${correction} — take that as an instruction.`
            : 'Ask them what to do instead, or propose a different action.'),
      }];
    }
  } else {
    deps.onAutoApproved(`${commands.length} writes (batch, auto-approved)`);
  }

  const pageDigest = await deps.pageDigest(signal);
  const outcomes: VerifiedChannelOutcome[] = [];
  for (let index = 0; index < commands.length; index++) {
    const command = commands[index]!;
    const intent = intents[index]!;
    const targetColumn = columnOf(deps.witness, command[1]);
    const boundTarget = intent.targetLabel ?? command.join(' ');
    const credential = deps.issueCredential({
      target: targetColumn ? `${boundTarget} in column "${targetColumn}"` : boundTarget,
      columnVerified: targetColumn !== undefined,
      pageDigest,
      before: intent.before,
      after: intent.after,
      approvalMode,
      permissionLevel: deps.permissionLevel(),
      sensitivity: intent.sensitivity!.level,
      ...(intent.sensitivity!.reason ? { sensitivityReason: intent.sensitivity!.reason } : {}),
    });
    const outcome = await deps.channel.write(command, credential, signal);
    if (outcome.kind === 'refused') {
      outcomes.push(outcome);
      break;
    }
    const readback = await readbackTarget(deps.perception, command, signal);
    const verdict = judge(
      command,
      outcome.result,
      { target: intent.targetLabel, before: intent.before, after: intent.after },
      readback,
    );
    outcomes.push({ ...outcome, verdict });
    // 已完成写入不做自动回滚；首个失败立即停止后续项目，避免扩大未知状态。
    if (verdict && !verdict.ok) break;
  }
  return outcomes;
}

/**
 * 完成单条浏览器写入的完整 Gate 流程：验证 ref 与元素类型、构造可读 intent、按权限确认，
 * 再签发一次性 credential 并执行写后回读。进程成功仅表示命令已运行，最终语义由 judge 判定。
 */
export async function requestWrite(
  deps: WriteFlowDeps,
  command: readonly string[],
  purpose: string | undefined,
  signal?: AbortSignal,
): Promise<VerifiedChannelOutcome> {
  if (command.length === 0) {
    return { kind: 'refused', message: 'Write command cannot be empty.' };
  }

  // freshness 必须先于所有意图探测，确保后续事实描述的是模型看到的元素，
  // 而不是当前恰好占用同一 ref 的另一个元素。
  const refusal = await preflightWrite(deps, command, signal);
  if (refusal) return refusal;

  const probeResult = await probeForIntent(deps.perception, command, purpose, signal);
  if (!probeResult.ok) {
    return {
      kind: 'refused',
      message: `Could not inspect page before write: ${probeResult.reason}`,
    };
  }

  const intent = probeResult.intent;
  const sensitivity = intent.sensitivity!;
  const decision = deps.decide(sensitivity.level);
  let approvalMode: ApprovalMode = 'auto';
  if (decision.ask) {
    approvalMode = 'human';
    deps.onBeforeAsk();
    const result = await askConfirmation(intent, deps.ask, decision.strength);
    if (result.decision !== 'approved') {
      if (result.correction) deps.onCorrection(result.correction, cardSummary(intent));
      const correction = result.correction ? ` The user typed: "${result.correction}"` : '';
      return {
        kind: 'refused',
        reason: 'not_approved',
        message:
          'The user did not approve this change, so the page was not touched. ' +
          (correction
            ? `${correction} — take that as an instruction.`
            : 'Ask them what to do instead, or propose a different action.'),
      };
    }
  } else {
    const summary = [
      `${command[0]} ${intent.targetLabel ?? command[1] ?? '?'}`,
      intent.after !== undefined ? ` → ${display(intent.after)}` : '',
      sensitivity.level === 'sensitive' ? ` (${sensitivity.reason})` : '',
    ].filter(Boolean).join('');
    deps.onAutoApproved(summary);
  }

  const targetColumn = columnOf(deps.witness, command[1]);
  const boundTarget = intent.targetLabel ?? command.join(' ');
  const credential = deps.issueCredential({
    target: targetColumn ? `${boundTarget} in column "${targetColumn}"` : boundTarget,
    columnVerified: targetColumn !== undefined,
    pageDigest: await deps.pageDigest(signal),
    before: intent.before,
    after: intent.after,
    approvalMode,
    permissionLevel: deps.permissionLevel(),
    sensitivity: sensitivity.level,
    ...(sensitivity.reason ? { sensitivityReason: sensitivity.reason } : {}),
  });

  // 有状态控件必须比较紧邻写入前后的页面状态；浏览器进程成功退出不能证明点击已生效。
  const stateBefore = await readbackState(deps.perception, command, probeResult.role, signal);
  const outcome = await deps.channel.write(command, credential, signal);
  if (outcome.kind === 'refused') return outcome;

  const readback = await readbackTarget(deps.perception, command, signal);
  const stateAfter = stateBefore.attempted
    ? await readbackState(deps.perception, command, probeResult.role, signal)
    : stateBefore;
  const stateChange = stateBefore.attempted && stateAfter.attempted
    ? {
        attempted: true,
        ...(probeResult.role ? { role: probeResult.role } : {}),
        before: stateBefore.state,
        after: stateAfter.state,
      }
    : { attempted: false };
  const verdict = judge(
    command,
    outcome.result,
    { target: intent.targetLabel, before: intent.before, after: intent.after },
    readback,
    stateChange,
  );
  return { ...outcome, verdict };
}

async function preflightWrite(
  deps: WriteFlowDeps,
  command: readonly string[],
  signal?: AbortSignal,
): Promise<Extract<VerifiedChannelOutcome, { kind: 'refused' }> | undefined> {
  const freshness = await checkRefFreshness(command, deps.witness, deps.perception, signal);
  if (!freshness.fresh) {
    return { kind: 'refused', reason: 'stale_ref', message: freshness.reason };
  }
  const validation = await validateElementType(command, deps.perception, signal);
  if (validation.valid) return undefined;

  const nearbyTextboxes = await findNearbyTextboxes(deps.perception, signal);
  let message = validation.reason;
  if (validation.suggestions && validation.suggestions.length > 0) {
    message += '\n\nSuggestions:\n' + validation.suggestions.map((suggestion) => `  - ${suggestion}`).join('\n');
  }
  if (nearbyTextboxes.length > 0) {
    message += '\n\nNearby textboxes you might have meant:\n' + nearbyTextboxes.map((textbox) => `  - ${textbox}`).join('\n');
  }
  return { kind: 'refused', reason: 'element_type_mismatch', message };
}

async function probeForIntent(
  perception: Perception,
  command: readonly string[],
  purpose: string | undefined,
  signal?: AbortSignal,
): Promise<{ ok: true; intent: WriteIntent; role?: string } | { ok: false; reason: string }> {
  const before = await readbackTarget(perception, command, signal);
  const target = command[1];
  const description = target ? await perception.describe(target, signal) : undefined;
  const targetLabel = description?.label;
  const sensitivity = classifySensitivity({
    verb: command[0]!,
    args: command,
    ...(targetLabel ? { targetLabel } : {}),
  });
  return {
    ok: true,
    ...(description?.role ? { role: description.role } : {}),
    intent: {
      verb: command[0]!,
      args: command,
      targetLabel,
      before: before.attempted ? before.value : null,
      after: extractAfterValue(command),
      purpose,
      sensitivity,
    },
  };
}

function extractAfterValue(command: readonly string[]): unknown {
  const verb = command[0];
  if ((verb === 'fill' || verb === 'type') && command.length > 2) return command[2];
  if (verb === 'select' && command.length > 2) return command.slice(2).join(', ');
  return undefined;
}

function display(value: unknown): string {
  const text = String(value);
  return text.trim() === '' ? '(empty)' : text;
}

function columnOf(witness: RefWitness, target: string | undefined): string | undefined {
  const match = target ? /^@?(e\d+)$/.exec(target.trim()) : null;
  return match ? witness.get(match[1]!)?.column : undefined;
}

function cardSummary(intent: WriteIntent): string {
  if (intent.purpose?.trim()) return intent.purpose.trim();
  const target = intent.targetLabel ?? intent.args[1] ?? '?';
  const after = intent.after !== undefined ? ` → ${display(intent.after)}` : '';
  return `${intent.verb} ${target}${after}`;
}

function batchSummary(intents: readonly WriteIntent[], purpose: string | undefined): string {
  if (purpose?.trim()) return purpose.trim();
  return `batch: ${intents.length} writes`;
}
