import type { Channel, VerifiedChannelOutcome } from '../channel/channel.js';
import {
  CapabilityRuntime,
  type CapabilityInvocation,
} from '../memory/capability/runtime.js';
import type { Perception } from '../perception/perception.js';
import type { PermissionLevel } from '../../runtime/config/config.js';
import { debugLog } from '../../runtime/logging/debug.js';
import type { ApprovalCredential, ApprovalMode, CredentialRequest } from './credential.js';
import {
  askBatchConfirmation,
  askConfirmation,
  type AskFn,
  type ConfirmStrength,
  type WriteIntent,
} from './confirmation.js';
import { judge } from './judge.js';
import { readbackState } from './readback.js';
import { classifySensitivity, type SensitivityReason } from './sensitivity.js';

export interface ChooseSpec {
  /** Ref of the dropdown trigger from a snapshot the model has read. */
  trigger: string;
  /** Visible option text; its ref does not exist until the trigger is opened. */
  option: string;
  /** Optional visible confirm-button text for modal dropdowns. */
  confirm?: string;
}

export interface CompositeFlowDeps {
  channel: Channel;
  perception: Perception;
  capabilityRuntime: CapabilityRuntime;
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
  witnessPage: (signal?: AbortSignal) => Promise<void>;
}

interface ElementIdentity {
  ref: string;
  role: string;
  name: string;
}

export async function requestCompositeWrite(
  deps: CompositeFlowDeps,
  invocation: CapabilityInvocation,
  purpose: string | undefined,
  signal?: AbortSignal,
): Promise<VerifiedChannelOutcome> {
  const prepared = await deps.capabilityRuntime.prepareCompositeWrite(invocation, signal);
  if (!prepared.ok) {
    return {
      kind: 'refused',
      reason: 'capability-preflight-failed',
      message: prepared.message,
    };
  }

  let plan = prepared.plan;
  if (plan.targets.length === 0) {
    const skipped = plan.skips.length
      ? ` ${plan.skips.length} requested cells were skipped without clicking.`
      : '';
    return {
      kind: 'refused',
      reason: 'no-supported-text-cells',
      message: `No writable text cells were found.${skipped}`,
    };
  }

  const intents: WriteIntent[] = plan.targets.map((target) => {
    const fieldLabel = target.slot === 0
      ? target.column
      : `${target.column}[${target.slot + 1}]`;
    const sensitivity = classifySensitivity({
      verb: 'fill',
      args: ['fill', target.column, target.after],
      targetLabel: fieldLabel,
    });
    return {
      verb: 'fill',
      args: ['fill', target.column, target.after],
      targetLabel: `${target.row} / ${fieldLabel}`,
      ...(target.exact ? {} : { groupLabel: fieldLabel }),
      before: target.before,
      after: target.after,
      sensitivity,
    };
  });
  const skipNote = [
    plan.intentionalSkips.length
      ? `Leaving these columns untouched without clicking: ${plan.intentionalSkips.join(', ')}.`
      : '',
    plan.skips.length
      ? `${plan.skips.length} requested non-text, readonly, or ambiguous cells will also be skipped without clicking.`
      : '',
  ].filter(Boolean).join(' ');
  const fullPurpose = [purpose?.trim() || invocation.operation.progress, skipNote]
    .filter(Boolean)
    .join(' ');

  const anySensitive = intents.some((intent) => intent.sensitivity?.level === 'sensitive');
  const decision = deps.decide(anySensitive ? 'sensitive' : 'ordinary');
  let approvalMode: ApprovalMode = 'auto';
  if (decision.ask) {
    approvalMode = 'human';
    deps.onBeforeAsk();
    const result = await askBatchConfirmation(intents, fullPurpose, deps.ask, decision.strength!);
    if (result.decision !== 'approved') {
      if (result.correction) {
        deps.onCorrection(result.correction, batchSummary(intents, fullPurpose));
      }
      return {
        kind: 'refused',
        reason: 'not_approved',
        message: 'The user did not approve this capability manifest, so the page was not touched.',
      };
    }
  } else {
    deps.onAutoApproved(`${plan.targets.length} capability writes (auto-approved)`);
  }

  // Recreate the entire manifest after approval. URL equality alone cannot
  // prove that virtual rows, old values, and artifact identity stayed fixed.
  const refreshed = await deps.capabilityRuntime.prepareCompositeWrite(invocation, signal);
  if (!refreshed.ok || refreshed.plan.binding !== plan.binding) {
    return {
      kind: 'refused',
      reason: 'page-changed-after-approval',
      message: 'The page or approved capability manifest changed after preflight. Nothing was written.',
    };
  }
  plan = refreshed.plan;
  const pageDigest = await deps.pageDigest(signal);
  if (pageDigest !== plan.url) {
    return {
      kind: 'refused',
      reason: 'page-changed-after-approval',
      message: 'The page changed after preflight. Nothing was written.',
    };
  }
  const credential = deps.issueCredential({
    target: `capability-manifest:${plan.binding}`,
    columnVerified: true,
    pageDigest,
    before: plan.targets.map((target) => ({
      row: target.row,
      column: target.column,
      slot: target.slot,
      value: target.before,
    })),
    after: plan.targets.map((target) => ({
      row: target.row,
      column: target.column,
      slot: target.slot,
      value: target.after,
    })),
    approvalMode,
    permissionLevel: deps.permissionLevel(),
    sensitivity: anySensitive ? 'sensitive' : 'ordinary',
  });
  return deps.capabilityRuntime.applyCompositeWrite(plan, credential, signal);
}

export async function requestChoose(
  deps: CompositeFlowDeps,
  spec: ChooseSpec,
  purpose: string | undefined,
  signal?: AbortSignal,
): Promise<VerifiedChannelOutcome> {
  const trigger = spec.trigger.trim();
  if (!/^@?e\d+$/.test(trigger)) {
    return {
      kind: 'refused',
      message:
        `"${spec.trigger}" is not an element reference. Pass the dropdown's own ` +
        `ref from a snapshot, e.g. {"trigger":"@e56","option":"普货"}.`,
    };
  }
  if (!spec.option.trim()) {
    return {
      kind: 'refused',
      message: 'Pass the option to choose as the text it shows on the page.',
    };
  }

  const description = await deps.perception.describe(trigger, signal);
  const triggerLabel = description?.label ?? trigger;
  const triggerSensitivity = classifySensitivity({
    verb: 'click',
    args: ['click', trigger],
    targetLabel: triggerLabel,
  });
  const optionSensitivity = classifySensitivity({
    verb: 'click',
    args: ['click', spec.option],
    targetLabel: spec.option,
  });
  const sensitivity = triggerSensitivity.level === 'sensitive'
    ? triggerSensitivity
    : optionSensitivity;
  const intent: WriteIntent = {
    verb: 'choose',
    args: ['choose', trigger, spec.option],
    targetLabel: triggerLabel,
    before: description?.label ?? null,
    after: spec.option,
    purpose,
    sensitivity,
  };

  const decision = deps.decide(sensitivity.level);
  let approvalMode: ApprovalMode = 'auto';
  if (decision.ask) {
    approvalMode = 'human';
    deps.onBeforeAsk();
    const result = await askConfirmation(intent, deps.ask, decision.strength!);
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
    deps.onAutoApproved(`choose ${triggerLabel} → ${spec.option}`);
  }

  const steps: string[] = [];
  // Ref numbers are renumbered when a modal opens. Diff role/name identities,
  // then use the refs from the snapshot that actually observed the new nodes.
  const beforeIdentities = await snapshotIdentities(deps.channel, signal);
  if (beforeIdentities.length === 0) {
    return chooseFailed(deps, steps, 'The page could not be read before opening.', signal);
  }

  const opened = await clickStep(
    deps,
    ['click', trigger],
    triggerLabel,
    spec.option,
    approvalMode,
    sensitivity,
    description?.role,
    signal,
  );
  steps.push(`open ${triggerLabel}`);
  if (opened.kind === 'refused') return chooseFailed(deps, steps, opened.message, signal);

  const pollStart = Date.now();
  const pollTimeout = 2000;
  let appeared = await pollForNewElements(deps.channel, beforeIdentities, pollTimeout, signal);
  let option = appeared.length > 0 ? resolveInNewElements(appeared, spec.option) : null;
  while (!option?.ok && Date.now() - pollStart < pollTimeout) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    appeared = await pollForNewElements(deps.channel, beforeIdentities, 100, signal);
    if (appeared.length > 0) option = resolveInNewElements(appeared, spec.option);
  }
  if (!option || !option.ok) {
    return chooseFailed(
      deps,
      steps,
      option?.reason
        ?? 'Nothing appeared after clicking the trigger. The dropdown may not have opened.',
      signal,
    );
  }

  const picked = await clickStep(
    deps,
    ['click', `@${option.ref}`],
    `option "${option.name}"`,
    spec.option,
    approvalMode,
    sensitivity,
    option.role,
    signal,
  );
  steps.push(`pick ${option.name}`);
  if (picked.kind === 'refused') return chooseFailed(deps, steps, picked.message, signal);

  if (spec.confirm?.trim()) {
    const confirm = resolveInNewElements(appeared, spec.confirm);
    if (!confirm.ok) return chooseFailed(deps, steps, confirm.reason, signal);
    const confirmed = await clickStep(
      deps,
      ['click', `@${confirm.ref}`],
      `button "${confirm.name}"`,
      spec.confirm,
      approvalMode,
      sensitivity,
      confirm.role,
      signal,
    );
    steps.push(`confirm ${confirm.name}`);
    if (confirmed.kind === 'refused') {
      return chooseFailed(deps, steps, confirmed.message, signal);
    }
  }

  const fresh = await freshSnapshot(deps, signal);
  return {
    kind: 'ran',
    verbClass: 'write',
    result: {
      exitCode: 0,
      stdout: [`✓ ${steps.join(' → ')}`, '', fresh].filter(Boolean).join('\n'),
      stderr: '',
    },
    audit: {
      credentialId: '(composite)',
      columnVerified: false,
      before: triggerLabel,
      after: spec.option,
      approvalMode,
      permissionLevel: deps.permissionLevel(),
      sensitivity: sensitivity.level,
      ...(sensitivity.reason ? { sensitivityReason: sensitivity.reason } : {}),
    },
    verdict: {
      ok: true,
      observed: `${steps.join(', ')} — the snapshot below is the page as it now stands`,
    },
  };
}

async function clickStep(
  deps: CompositeFlowDeps,
  command: readonly string[],
  boundTarget: string,
  approvedValue: string,
  approvalMode: ApprovalMode,
  sensitivity: { level: 'ordinary' | 'sensitive'; reason?: SensitivityReason },
  role: string | undefined,
  signal?: AbortSignal,
): Promise<VerifiedChannelOutcome> {
  // One approval covers the sequence, but each page mutation gets a fresh,
  // page-bound, single-use credential immediately before it runs.
  const credential = deps.issueCredential({
    target: boundTarget,
    pageDigest: await deps.pageDigest(signal),
    before: null,
    after: approvedValue,
    approvalMode,
    permissionLevel: deps.permissionLevel(),
    sensitivity: sensitivity.level,
    ...(sensitivity.reason ? { sensitivityReason: sensitivity.reason } : {}),
  });
  const stateBefore = await readbackState(deps.perception, command, role, signal);
  const outcome = await deps.channel.write(command, credential, signal);
  if (outcome.kind === 'refused') return outcome;
  const stateAfter = stateBefore.attempted
    ? await readbackState(deps.perception, command, role, signal)
    : stateBefore;
  const verdict = judge(command, outcome.result, undefined, undefined, {
    attempted: stateBefore.attempted && stateAfter.attempted,
    ...(role ? { role } : {}),
    ...(stateBefore.state ? { before: stateBefore.state } : {}),
    ...(stateAfter.state ? { after: stateAfter.state } : {}),
  });
  return { ...outcome, verdict };
}

async function chooseFailed(
  deps: CompositeFlowDeps,
  steps: readonly string[],
  reason: string,
  signal?: AbortSignal,
): Promise<VerifiedChannelOutcome> {
  const done = steps.length > 0 ? `Completed: ${steps.join(' → ')}. ` : '';
  const fresh = await freshSnapshot(deps, signal);
  return {
    kind: 'refused',
    reason: 'choose_failed',
    message:
      `${done}The sequence stopped: ${reason}` +
      (fresh ? `\n\nThe page as it now stands:\n${fresh}` : ''),
  };
}

async function snapshotIdentities(
  channel: Channel,
  signal?: AbortSignal,
): Promise<ElementIdentity[]> {
  try {
    const outcome = await channel.probe(['snapshot', '-i'], signal);
    if (outcome.kind === 'refused') return [];
    let snapshotText = '';
    try {
      const parsed = JSON.parse(outcome.result.stdout) as { data?: { snapshot?: unknown } };
      if (typeof parsed?.data?.snapshot === 'string') snapshotText = parsed.data.snapshot;
    } catch {
      snapshotText = outcome.result.stdout;
    }
    if (!snapshotText) return [];

    const identities: ElementIdentity[] = [];
    for (const line of snapshotText.split('\n')) {
      const refMatch = /\bref=(e\d+)\b/.exec(line);
      if (!refMatch) continue;
      const trimmed = line.replace(/^\s*-?\s*/, '');
      const roleMatch = /^([a-z]+)\b/.exec(trimmed);
      const nameMatch = /"((?:[^"\\]|\\.)*)"/.exec(trimmed);
      identities.push({
        ref: refMatch[1]!,
        role: roleMatch?.[1] ?? '',
        name: nameMatch ? nameMatch[1]!.replace(/\\(.)/g, '$1') : '',
      });
    }
    return identities;
  } catch {
    return [];
  }
}

async function pollForNewElements(
  channel: Channel,
  before: ElementIdentity[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ElementIdentity[]> {
  const start = Date.now();
  const beforeSet = new Set(before.map((element) => `${element.role}\x00${element.name}`));
  debugLog(`[pollForNewElements] starting poll, before has ${before.length} elements`);
  let attempts = 0;
  while (Date.now() - start < timeoutMs) {
    if (signal?.aborted) return [];
    const now = await snapshotIdentities(channel, signal);
    attempts++;
    debugLog(`[pollForNewElements] attempt ${attempts}: got ${now.length} elements`);
    if (now.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      continue;
    }
    const appeared = now.filter(
      (element) => !beforeSet.has(`${element.role}\x00${element.name}`),
    );
    debugLog(`[pollForNewElements] attempt ${attempts}: ${appeared.length} new elements`);
    if (appeared.length > 0) {
      debugLog(`[pollForNewElements] found ${appeared.length} new after ${attempts} attempts`);
      return appeared;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  debugLog(`[pollForNewElements] timeout after ${attempts} attempts, found nothing new`);
  return [];
}

function resolveInNewElements(
  scope: ElementIdentity[],
  wanted: string,
): { ok: true; ref: string; name: string; role: string } | { ok: false; reason: string } {
  const normalized = squash(wanted);
  const exact = scope.filter((element) => squash(element.name) === normalized);
  if (exact.length === 1) return { ok: true, ...exact[0]! };
  const contains = scope.filter((element) => squash(element.name).includes(normalized));
  if (contains.length === 1) return { ok: true, ...contains[0]! };
  if (exact.length === 0 && contains.length === 0) {
    const showing = scope.map((element) => element.name).filter((name) => name.trim()).slice(0, 12);
    return {
      ok: false,
      reason:
        `Nothing in the opened dropdown reads "${wanted}". What appeared: ` +
        `${showing.join(', ') || '(no named elements)'}. ` +
        `The dropdown may not have fully loaded, or the option may be spelled differently.`,
    };
  }
  const hits = exact.length > 0 ? exact : contains;
  return {
    ok: false,
    reason:
      `"${wanted}" matches ${hits.length} elements in the dropdown: ` +
      `${hits.map((element) => `@${element.ref} ${element.role} "${element.name}"`).join(', ')}. ` +
      `There is no way to tell which one you meant.`,
  };
}

async function freshSnapshot(
  deps: CompositeFlowDeps,
  signal?: AbortSignal,
): Promise<string> {
  try {
    const observation = await deps.perception.structure(signal);
    await deps.witnessPage(signal);
    return observation.text.trim();
  } catch {
    return '';
  }
}

function squash(name: string): string {
  return name.replace(/\s+/g, '').toLowerCase();
}

function display(value: unknown): string {
  const text = String(value);
  return text.trim() === '' ? '(empty)' : text;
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
