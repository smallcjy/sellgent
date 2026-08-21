import type { Channel, Verdict, VerifiedChannelOutcome } from '../channel/channel.js';
import type { Perception, RefIdentity } from '../perception/perception.js';
import type { PermissionLevel } from '../../runtime/config/config.js';
import {
  durableEffectContract,
  durableFactDigest,
  durableIntentDigest,
  type DurableEffectSource,
} from '../durable/effectContract.js';
import {
  approvalPayloadDigest,
  approvalPresentationDigest,
  type ActionAuthorizationPlan,
  type ApprovalPresentation,
} from '../approval/contract.js';
import type {
  ApprovalCredential,
  ApprovalMode,
  ApprovalReference,
  CredentialRequest,
} from './credential.js';
import {
  askBatchConfirmation,
  askConfirmation,
  type AskFn,
  type ConfirmStrength,
  type WriteIntent,
} from './confirmation.js';
import { validateElementType, findNearbyTextboxes } from './elementTypeValidation.js';
import { judge } from './judge.js';
import {
  readbackState,
  readbackTarget,
  type Readback,
} from './readback.js';
import { checkRefFreshness, RefWitness, VALUE_WRITING_VERBS } from './refFreshness.js';
import {
  classifySensitivity,
  type SensitivityReason,
  type WriteSensitivity,
} from './sensitivity.js';
import {
  captureWriteEffect,
  executableWriteCommand,
  validateClickPrecondition,
  validateCheckedPrecondition,
  validateValuePrecondition,
  type ClickNavigationFacts,
  type WriteEffectIntent,
} from './writeEffect.js';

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
 * Gate 在内存中交给 durable Run 边界的写意图。
 *
 * @remarks
 * 该结构可以短暂携带目标值，但持久层只能保存其摘要；浏览器 ref 与
 * approval credential 均不得跨越此边界。
 */
export type WriteRecoveryIntent = {
  verb: string;
  pageDigest: string;
  target?: RefIdentity;
  effect: DurableEffectSource;
  authorization: ActionAuthorizationPlan;
};

/** RunStore durable intent commit 对 Gate 的唯一准入结果。 */
export type PreparedWriteAction =
  | { kind: 'prepared'; actionId: string; requestId?: string }
  | { kind: 'duplicate'; actionId: string; duplicateOf: string; message: string };

/** 单条写操作进入可能执行区间前的 durable checkpoint 回调。 */
export type WriteLifecycle = {
  intentPrepared(intent: WriteRecoveryIntent): Promise<PreparedWriteAction>;
  approvalGranted(): Promise<ApprovalReference>;
  /** 仅划定人工等待结束；不签发 authority，也不表达审批结论。 */
  approvalSettled(): void;
  dispatchStarted(): Promise<void>;
};

/** 已 durable commit、可用于签发当前进程 credential 的授权事实。 */
type CommittedWriteAuthorization = {
  approvalMode: ApprovalMode;
  permissionLevel: PermissionLevel;
  sensitivity: WriteSensitivity;
  sensitivityReason?: SensitivityReason;
  approvalReference?: ApprovalReference;
};

/** 恢复 authorized Action 时必须重新证明的持久化摘要。 */
export type AuthorizedWriteBinding = CommittedWriteAuthorization & {
  durablePageDigest: string;
  intentDigest: string;
  target: { role: string; name: string; column?: string };
  payloadDigest: string;
  presentationDigest: string;
};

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
    const outcome = await deps.channel.write(executableWriteCommand(command), credential, signal);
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
  lifecycle?: WriteLifecycle,
): Promise<VerifiedChannelOutcome> {
  if (command.length === 0) {
    return { kind: 'refused', message: 'Write command cannot be empty.' };
  }
  const inspection = await inspectWrite(deps, command, purpose, signal);
  if (!inspection.ok) return inspection.refusal;
  const { intent, effect, pageDigest, plannedClickTarget } = inspection;
  const sensitivity = intent.sensitivity!;
  const decision = deps.decide(sensitivity.level);
  const authorization = authorizationPlan(
    deps,
    command,
    intent,
    sensitivity.level,
    sensitivity.reason,
    decision.ask ? decision.strength : undefined,
  );
  let preparedAction: PreparedWriteAction | undefined;
  if (lifecycle) {
    const target = plannedClickTarget?.identity ?? targetIdentity(deps.witness, command[1]);
    preparedAction = await lifecycle.intentPrepared({
      verb: command[0]!,
      pageDigest,
      ...(target ? { target } : {}),
      effect,
      authorization,
    });
    if (preparedAction.kind === 'duplicate') {
      return {
        kind: 'refused',
        reason: 'duplicate_write',
        message: preparedAction.message,
      };
    }
  }
  let approvalMode: ApprovalMode = 'auto';
  let approvalReference: ApprovalReference | undefined;
  if (decision.ask) {
    approvalMode = 'human';
    deps.onBeforeAsk();
    let result: Awaited<ReturnType<typeof askConfirmation>>;
    try {
      result = await askConfirmation(
        preparedAction?.kind === 'prepared' && preparedAction.requestId
          ? { ...intent, requestId: preparedAction.requestId }
          : intent,
        deps.ask,
        decision.strength,
      );
    } finally {
      lifecycle?.approvalSettled();
    }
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
    approvalReference = lifecycle ? await lifecycle.approvalGranted() : undefined;
  } else {
    const summary = [
      `${command[0]} ${intent.targetLabel ?? command[1] ?? '?'}`,
      intent.after !== undefined ? ` → ${display(intent.after)}` : '',
      sensitivity.level === 'sensitive' ? ` (${sensitivity.reason})` : '',
    ].filter(Boolean).join('');
    deps.onAutoApproved(summary);
  }

  return executeCommittedWrite(
    deps,
    command,
    inspection,
    {
      approvalMode,
      permissionLevel: authorization.permissionLevel,
      sensitivity: authorization.sensitivity,
      ...(authorization.sensitivityReason
        ? { sensitivityReason: authorization.sensitivityReason }
        : {}),
      ...(approvalReference ? { approvalReference } : {}),
    },
    signal,
    lifecycle,
  );
}

/**
 * 从 durable authorized 边界恢复写入；调用方必须先把旧 ref 换成实时唯一 ref。
 * 本函数只接受已提交摘要，不会再次询问用户，也不会复用旧 credential。
 */
export async function executeAuthorizedWrite(
  deps: WriteFlowDeps,
  command: readonly string[],
  purpose: string | undefined,
  binding: AuthorizedWriteBinding,
  signal?: AbortSignal,
  lifecycle?: Pick<WriteLifecycle, 'dispatchStarted'>,
): Promise<VerifiedChannelOutcome> {
  if (approvalPayloadDigest(command) !== binding.payloadDigest) {
    return changedAfterApproval(
      'The authorized command no longer matches its durable payload.',
    );
  }
  const inspection = await inspectWrite(deps, command, purpose, signal);
  if (!inspection.ok) {
    return changedAfterApproval(inspection.refusal.message);
  }
  if (
    approvalPresentationDigest(approvalPresentation(inspection.intent))
    !== binding.presentationDigest
  ) {
    return changedAfterApproval(
      'The live approval facts no longer match the durable decision.',
    );
  }
  const livePageDigest = durableFactDigest(inspection.pageDigest);
  if (livePageDigest !== binding.durablePageDigest) {
    return changedAfterApproval('The live page no longer matches the durable decision.');
  }
  const liveIntentDigest = durableIntentDigest({
    verb: command[0] ?? '',
    pageDigest: livePageDigest,
    target: binding.target,
    effect: durableEffectContract(inspection.effect, true),
  });
  if (liveIntentDigest !== binding.intentDigest) {
    return changedAfterApproval(
      'The target state or expected postcondition changed after approval.',
    );
  }
  return executeCommittedWrite(
    deps,
    command,
    inspection,
    binding,
    signal,
    lifecycle,
  );
}

/** 审批已经提交后，完成最后一次只读校验、dispatch checkpoint、写入和回读。 */
async function executeCommittedWrite(
  deps: WriteFlowDeps,
  command: readonly string[],
  inspection: WriteInspection,
  authorization: CommittedWriteAuthorization,
  signal?: AbortSignal,
  lifecycle?: Pick<WriteLifecycle, 'dispatchStarted'>,
): Promise<VerifiedChannelOutcome> {
  const {
    intent,
    effect,
    pageDigest,
    plannedClickTarget,
    plannedRole,
    nativeSingleSelect,
  } = inspection;

  // 审批不授权一个已经变化的页面。重新校验发生在 dispatch checkpoint 之前，
  // 因此此处中断或拒绝仍能被恢复为“确定没有进入可能写入区间”。
  const postApprovalRefusal = await preflightWrite(deps, command, signal);
  if (postApprovalRefusal) {
    return changedAfterApproval(postApprovalRefusal.message);
  }
  const currentPageDigest = await deps.pageDigest(signal);
  if (currentPageDigest !== pageDigest) {
    return changedAfterApproval('The page changed after approval.');
  }
  const currentClickTarget = await probeClickTarget(deps.perception, command, signal);
  const clickTargetBound = plannedClickTarget !== undefined
    && currentClickTarget?.unique === true
    && sameTargetIdentity(plannedClickTarget.identity, currentClickTarget.identity);
  const stateBefore = await readbackState(
    deps.perception,
    command,
    plannedRole,
    signal,
  );
  const currentAriaChecked = await readAriaChecked(deps.perception, command, signal);
  const currentValue = await readbackTarget(deps.perception, command, signal);
  const currentNavigation = await probeClickNavigation(
    deps.perception,
    command,
    plannedRole,
    currentPageDigest,
    signal,
  );
  const checkedPreconditionFailure = validateCheckedPrecondition(
    effect,
    stateBefore,
    currentAriaChecked,
  );
  if (checkedPreconditionFailure) {
    return changedAfterApproval(checkedPreconditionFailure);
  }
  const valuePreconditionFailure = validateValuePrecondition(effect, currentValue);
  if (valuePreconditionFailure) {
    return changedAfterApproval(valuePreconditionFailure);
  }
  const clickPreconditionFailure = validateClickPrecondition(effect, {
    valueBefore: currentValue,
    stateBefore,
    ...(currentAriaChecked !== undefined ? { ariaChecked: currentAriaChecked } : {}),
    nativeSingleSelect,
    clickTargetBound,
    ...(currentNavigation ? { navigation: currentNavigation } : {}),
  });
  if (clickPreconditionFailure) {
    return changedAfterApproval(clickPreconditionFailure);
  }

  const targetColumn = columnOf(deps.witness, command[1]);
  const boundTarget = intent.targetLabel ?? command.join(' ');
  const credential = deps.issueCredential({
    target: targetColumn ? `${boundTarget} in column "${targetColumn}"` : boundTarget,
    columnVerified: targetColumn !== undefined,
    pageDigest: currentPageDigest,
    before: intent.before,
    after: intent.after,
    approvalMode: authorization.approvalMode,
    permissionLevel: authorization.permissionLevel,
    sensitivity: authorization.sensitivity,
    ...(authorization.sensitivityReason
      ? { sensitivityReason: authorization.sensitivityReason }
      : {}),
    ...(authorization.approvalReference
      ? { approvalReference: authorization.approvalReference }
      : {}),
  });

  // dispatching 只覆盖浏览器命令可能已经产生外部效果、但工具结果尚未 durable commit
  // 的区间。等待审批和审批后校验保持 awaiting_approval/authorized。
  await lifecycle?.dispatchStarted();
  const outcome = await deps.channel.write(executableWriteCommand(command), credential, signal);
  if (outcome.kind === 'refused') return outcome;

  const readback = await readbackTarget(deps.perception, command, signal);
  const stateAfter = stateBefore.attempted
    ? await readbackState(deps.perception, command, plannedRole, signal)
    : stateBefore;
  const stateChange = stateBefore.attempted && stateAfter.attempted
    ? {
        attempted: true,
        ...(plannedRole ? { role: plannedRole } : {}),
        before: stateBefore.state,
        after: stateAfter.state,
      }
    : { attempted: false };
  const reportedVerdict = judge(
    command,
    outcome.result,
    { target: intent.targetLabel, before: intent.before, after: intent.after },
    readback,
    stateChange,
  );
  const verdict = effect.kind === 'url_equals' && reportedVerdict.ok
    ? await verifyNavigationEffect(deps.perception, effect, signal)
    : reportedVerdict;
  return { ...outcome, verdict };
}

function changedAfterApproval(message: string): Extract<
  VerifiedChannelOutcome,
  { kind: 'refused' }
> {
  const suffix = message.trim().replace(/\s*Nothing was written\.\s*$/i, '');
  return {
    kind: 'refused',
    reason: 'page-changed-after-approval',
    message: `${suffix} Nothing was written.`,
  };
}

/** 恢复时重新展示审批卡所需的 durable 摘要绑定。 */
export type PendingApprovalBinding = {
  requestId: string;
  strength: ConfirmStrength;
  payloadDigest: string;
  presentationDigest: string;
};

/** pending approval 的实时重建结果。 */
export type PendingApprovalReview =
  | { kind: 'approved' }
  | { kind: 'not_approved'; correction?: string }
  | { kind: 'invalid'; message: string };

/**
 * 使用新 ref 重建并重新展示一个 durable approval request。
 *
 * @param deps - Gate 的实时页面和终端依赖。
 * @param command - 已替换为实时唯一 ref 的浏览器命令。
 * @param purpose - 原模型工具调用的语义目的。
 * @param binding - Action 中持久化的 request 与摘要。
 * @param signal - 页面探测和确认输入的取消信号。
 * @returns 用户决定，或在展示前发现摘要漂移的 fail-closed 结果。
 *
 * @remarks
 * 本函数只读取页面和用户输入，不签发 credential，也不执行 Channel 写入。
 */
export async function reviewPendingApproval(
  deps: WriteFlowDeps,
  command: readonly string[],
  purpose: string | undefined,
  binding: PendingApprovalBinding,
  signal?: AbortSignal,
): Promise<PendingApprovalReview> {
  if (approvalPayloadDigest(command) !== binding.payloadDigest) {
    return { kind: 'invalid', message: 'The pending approval payload no longer matches its durable request.' };
  }
  const inspection = await inspectWrite(deps, command, purpose, signal);
  if (!inspection.ok) return { kind: 'invalid', message: inspection.refusal.message };
  if (
    approvalPresentationDigest(approvalPresentation(inspection.intent))
    !== binding.presentationDigest
  ) {
    return {
      kind: 'invalid',
      message: 'The live approval card no longer matches the durable request.',
    };
  }
  deps.onBeforeAsk();
  const result = await askConfirmation(
    { ...inspection.intent, requestId: binding.requestId },
    deps.ask,
    binding.strength,
  );
  return result.decision === 'approved'
    ? { kind: 'approved' }
    : {
        kind: 'not_approved',
        ...(result.correction ? { correction: result.correction } : {}),
      };
}

type WriteInspection = {
  ok: true;
  intent: WriteIntent;
  effect: WriteEffectIntent;
  pageDigest: string;
  plannedAriaChecked?: string;
  plannedClickTarget?: ClickTargetProbe;
  plannedNavigation?: ClickNavigationFacts;
  plannedRole?: string;
  plannedState: Awaited<ReturnType<typeof readbackState>>;
  nativeSingleSelect: boolean;
};

async function inspectWrite(
  deps: WriteFlowDeps,
  command: readonly string[],
  purpose: string | undefined,
  signal?: AbortSignal,
): Promise<
  | WriteInspection
  | { ok: false; refusal: Extract<VerifiedChannelOutcome, { kind: 'refused' }> }
> {
  const refusal = await preflightWrite(deps, command, signal);
  if (refusal) return { ok: false, refusal };
  const probeResult = await probeForIntent(deps.perception, command, purpose, signal);
  if (!probeResult.ok) {
    return {
      ok: false,
      refusal: {
        kind: 'refused',
        message: `Could not inspect page before write: ${probeResult.reason}`,
      },
    };
  }
  const plannedClickTarget = await probeClickTarget(deps.perception, command, signal);
  const plannedRole = plannedClickTarget?.identity.role ?? probeResult.role;
  const plannedState = await readbackState(
    deps.perception,
    command,
    plannedRole,
    signal,
  );
  const plannedAriaChecked = await readAriaChecked(deps.perception, command, signal);
  const nativeSingleSelect = await probeNativeSingleSelect(
    deps.perception,
    command,
    probeResult.role,
    signal,
  );
  const pageDigest = await deps.pageDigest(signal);
  const plannedNavigation = await probeClickNavigation(
    deps.perception,
    command,
    plannedRole,
    pageDigest,
    signal,
  );
  const effect = captureWriteEffect(command, {
    valueBefore: probeResult.valueBefore,
    stateBefore: plannedState,
    ...(plannedAriaChecked !== undefined ? { ariaChecked: plannedAriaChecked } : {}),
    nativeSingleSelect,
    clickTargetBound: plannedClickTarget?.unique === true,
    ...(plannedNavigation ? { navigation: plannedNavigation } : {}),
  });
  return {
    ok: true,
    intent: presentEffect(probeResult.intent, effect, plannedAriaChecked),
    effect,
    pageDigest,
    ...(plannedAriaChecked !== undefined ? { plannedAriaChecked } : {}),
    ...(plannedClickTarget ? { plannedClickTarget } : {}),
    ...(plannedNavigation ? { plannedNavigation } : {}),
    ...(plannedRole ? { plannedRole } : {}),
    plannedState,
    nativeSingleSelect,
  };
}

function authorizationPlan(
  deps: WriteFlowDeps,
  command: readonly string[],
  intent: WriteIntent,
  sensitivity: 'ordinary' | 'sensitive',
  sensitivityReason: SensitivityReason | undefined,
  strength: ConfirmStrength | undefined,
): ActionAuthorizationPlan {
  const presentation = approvalPresentation(intent);
  return {
    mode: strength ? 'human' : 'auto',
    permissionLevel: deps.permissionLevel(),
    ...(strength ? { strength } : {}),
    sensitivity,
    ...(sensitivityReason ? { sensitivityReason } : {}),
    payloadDigest: approvalPayloadDigest(command),
    presentationDigest: approvalPresentationDigest(presentation),
  };
}

function approvalPresentation(intent: WriteIntent): ApprovalPresentation {
  return {
    verb: intent.verb,
    args: intent.args,
    ...(intent.targetLabel ? { targetLabel: intent.targetLabel } : {}),
    before: intent.before,
    ...(intent.after !== undefined ? { after: intent.after } : {}),
    ...(intent.purpose ? { purpose: intent.purpose } : {}),
    sensitivity: {
      level: intent.sensitivity?.level ?? 'ordinary',
      ...(intent.sensitivity?.reason ? { reason: intent.sensitivity.reason } : {}),
    },
  };
}

type ClickTargetProbe = {
  identity: RefIdentity;
  unique: boolean;
};

/** 为可恢复 click 建立与旧 ref 无关的实时语义目标绑定。 */
async function probeClickTarget(
  perception: Perception,
  command: readonly string[],
  signal?: AbortSignal,
): Promise<ClickTargetProbe | undefined> {
  const match = command[0] === 'click' && command[1]
    ? /^@?(e\d+)$/.exec(command[1].trim())
    : null;
  if (!match) return undefined;

  try {
    const refs = await perception.refMapWithColumns(signal);
    const identity = refs.get(match[1]!);
    if (!identity) return undefined;
    const matches = [...refs.values()].filter((candidate) => (
      sameTargetIdentity(identity, candidate)
    ));
    return { identity: { ...identity }, unique: matches.length === 1 };
  } catch {
    return undefined;
  }
}

/** 只读取 link click 建立确定导航所需的 href 与 browsing target。 */
async function probeClickNavigation(
  perception: Perception,
  command: readonly string[],
  role: string | undefined,
  currentUrl: string,
  signal?: AbortSignal,
): Promise<ClickNavigationFacts | undefined> {
  const target = command[1];
  if (command[0] !== 'click' || !target || role?.toLowerCase() !== 'link') {
    return undefined;
  }
  try {
    const [href, browsingTarget] = await Promise.all([
      perception.attribute(target, 'href', signal),
      perception.attribute(target, 'target', signal),
    ]);
    if (href.exitCode !== 0 || browsingTarget.exitCode !== 0) return undefined;
    return {
      currentUrl,
      href: href.text,
      browsingTarget: browsingTarget.text,
    };
  } catch {
    return undefined;
  }
}

/** 正常执行路径也用实时 URL 核实导航，避免只凭 click 的零退出码完成 Action。 */
async function verifyNavigationEffect(
  perception: Perception,
  effect: Extract<WriteEffectIntent, { kind: 'url_equals' }>,
  signal?: AbortSignal,
): Promise<Verdict> {
  const observed = await perception.currentUrl(signal);
  if (!observed) {
    return {
      ok: false,
      failure: 'perception',
      observed: 'The click reported success, but the current URL could not be read',
      nextStep: 'Read the current page before deciding whether any further navigation is safe.',
    };
  }
  if (observed === effect.expectedAfter) {
    return { ok: true, observed: 'the browser is at the approved destination' };
  }
  if (observed === effect.expectedBefore) {
    return {
      ok: false,
      failure: 'execution',
      observed: 'The click reported success, but the browser stayed on the original page',
      nextStep: 'Inspect the link and page state before choosing a different navigation action.',
    };
  }
  return {
    ok: false,
    failure: 'intent',
    observed: 'The browser navigated somewhere other than the approved destination',
    nextStep: 'Do not navigate again. Report the unexpected destination and ask the user how to proceed.',
  };
}

async function probeNativeSingleSelect(
  perception: Perception,
  command: readonly string[],
  role: string | undefined,
  signal?: AbortSignal,
): Promise<boolean> {
  const target = command[1];
  if (command[0] !== 'select' || !target || role?.toLowerCase() !== 'combobox') {
    return false;
  }
  try {
    const [explicitRole, markup] = await Promise.all([
      perception.attribute(target, 'role', signal),
      perception.html(target, signal),
    ]);
    const probesSucceeded = [explicitRole, markup].every(
      (observation) => observation.exitCode === 0,
    );
    return probesSucceeded
      && explicitRole.text.trim() === ''
      && /<option(?:\s|>)/i.test(markup.text);
  } catch {
    return false;
  }
}

async function readAriaChecked(
  perception: Perception,
  command: readonly string[],
  signal?: AbortSignal,
): Promise<string | undefined> {
  const verb = command[0];
  const target = command[1];
  if ((verb !== 'check' && verb !== 'uncheck') || !target) return undefined;
  try {
    const observed = await perception.attribute(target, 'aria-checked', signal);
    if (observed.exitCode !== 0 && observed.exitCode !== null) return undefined;
    return observed.text;
  } catch {
    return undefined;
  }
}

function presentEffect(
  intent: WriteIntent,
  effect: WriteEffectIntent,
  ariaChecked: string | undefined,
): WriteIntent {
  if (effect.kind === 'expanded_equals') {
    return {
      ...intent,
      before: effect.expectedBefore ? 'expanded' : 'collapsed',
      after: effect.expectedAfter ? 'expanded' : 'collapsed',
    };
  }
  if (intent.verb !== 'check' && intent.verb !== 'uncheck') return intent;
  const expectedAfter = intent.verb === 'check' ? 'checked' : 'unchecked';
  const before = ariaChecked?.trim().toLowerCase() === 'mixed'
    ? 'mixed'
    : effect.kind === 'checked_equals'
      ? effect.expectedBefore ? 'checked' : 'unchecked'
      : intent.before;
  return { ...intent, before, after: expectedAfter };
}

function targetIdentity(
  witness: RefWitness,
  target: string | undefined,
): RefIdentity | undefined {
  const match = target ? /^@?(e\d+)$/.exec(target.trim()) : null;
  const remembered = match ? witness.get(match[1]!) : undefined;
  return remembered ? { ...remembered } : undefined;
}

function sameTargetIdentity(expected: RefIdentity, observed: RefIdentity): boolean {
  return expected.role === observed.role
    && expected.name === observed.name
    && expected.column === observed.column;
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
): Promise<
  | { ok: true; intent: WriteIntent; valueBefore: Readback; role?: string }
  | { ok: false; reason: string }
> {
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
    valueBefore: before,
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
  if (verb === 'clear') return '';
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
