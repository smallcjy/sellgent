import type { Channel, ChannelOutcome, VerifiedChannelOutcome } from '../channel/channel.js';
import { CapabilityRuntime, type CapabilityInvocation } from '../memory/capability/runtime.js';
import { classify } from '../channel/verbs.js';
import { parseRefMap, type Perception } from '../perception/perception.js';
import type { RiskLevel } from '../../runtime/logging/operationLog.js';
import type { PermissionLevel } from '../../runtime/config/config.js';
import { createCredential, type ApprovalMode } from './credential.js';
import {
  askConfirmation,
  askBatchConfirmation,
  type WriteIntent,
  type AskFn,
  type ConfirmStrength,
} from './confirmation.js';
import { judge, type Verdict } from './judge.js';
import { readbackTarget, readbackState } from './readback.js';
import { classifySensitivity, type SensitivityReason } from './sensitivity.js';
import { validateElementType, findNearbyTextboxes } from './elementTypeValidation.js';
import { RefWitness, checkRefFreshness } from './refFreshness.js';
import { debugLog } from '../../runtime/logging/debug.js';

/**
 * The gate: intercepts write operations, shows confirmation cards, issues
 * single-use approval credentials.
 *
 * "Bypass the gate" cannot be expressed: channel.write() requires a credential,
 * and only the gate can create one.
 *
 * Permission levels decide how often the user is asked, not *whether* a write
 * goes through the gate — there is one path for all writes, and it runs here.
 */
export interface GateDeps {
  channel: Channel;
  /** Reads values off the page, for the before/after comparison. */
  perception: Perception;
  /** Reads the user's answer. Owned by the CLI — see AskFn. */
  ask: AskFn;
  /**
   * Called before the card is drawn, so the surface can clear transient output
   * (the progress spinner) that would otherwise sit on top of the question.
   */
  onBeforeAsk?: () => void;
  /**
   * Called after a write is auto-approved (not asked). Shows a one-liner so the
   * user sees what happened.
   */
  onAutoApproved?: (summary: string) => void;
  /**
   * Called when the user answers a card by typing a correction instead of
   * approving. Reported, not acted on: the gate hands over what was said and
   * what was proposed, and whoever listens decides whether it is worth keeping.
   *
   * The gate does not own memory. It issues approval credentials, and giving it
   * a second responsibility is how that one stops being auditable.
   */
  onCorrection?: (correction: string, proposed: string) => void;
  /** Initial permission level. Mutable; switchable at runtime. */
  permissionLevel: PermissionLevel;
}

/**
 * One custom-dropdown selection, named the way a person would name it.
 *
 * The model supplies the trigger's ref and the option's *visible text* — not the
 * option's ref, because that ref does not exist yet. The options are rendered by
 * the click on the trigger, so any ref the model could name for them would come
 * from a snapshot taken before they were on the page.
 *
 * That is what makes this a composite rather than three tool calls: the middle
 * address is only knowable between the first click and the second, which is
 * inside the sequence. Measured on the run this came from, that shape cost four
 * model round-trips per row — click, snapshot, click, snapshot — and stages 4
 * through 6 of the template are made of almost nothing else.
 */
export interface ChooseSpec {
  /** The dropdown's own ref, from a snapshot the model has read: `@e56`. */
  trigger: string;
  /** The option's visible text, e.g. `普货`. Resolved after the dropdown opens. */
  option: string;
  /**
   * A confirm button's visible text, for dropdowns that live in a modal.
   *
   * Absent for a plain dropdown, where picking the option commits it. Resolved
   * by name like the option, and for the same reason — the dialog's buttons are
   * not on the page until it opens.
   */
  confirm?: string;
}

export class Gate {
  private readonly channel: Channel;
  private readonly perception: Perception;
  private readonly ask: AskFn;
  private readonly onBeforeAsk: () => void;
  private readonly onAutoApproved: (summary: string) => void;
  private readonly onCorrection: (correction: string, proposed: string) => void;
  private readonly capabilityRuntime: CapabilityRuntime;
  /**
   * Mutable permission level, switchable at runtime via `/permission`.
   *
   * This is the one field whose post-construction mutation is deliberate. Every
   * other dependency is fixed at startup; this one is explicitly user-controlled.
   */
  private permissionLevel: PermissionLevel;
  /**
   * What the model last saw at each ref.
   *
   * Owned here because the gate is what has to refuse on it, and fed by the
   * loop through `witnessSnapshot` on every snapshot the model reads. Splitting
   * ownership from the refusal would put the two halves of one invariant in two
   * files, which is how they drift apart.
   */
  private readonly witness = new RefWitness();

  constructor(deps: GateDeps) {
    this.channel = deps.channel;
    this.perception = deps.perception;
    this.ask = deps.ask;
    this.onBeforeAsk = deps.onBeforeAsk ?? (() => {});
    this.onAutoApproved = deps.onAutoApproved ?? (() => {});
    this.onCorrection = deps.onCorrection ?? (() => {});
    this.capabilityRuntime = new CapabilityRuntime(deps.channel);
    this.permissionLevel = deps.permissionLevel;
  }

  /** Read current permission level. */
  getPermissionLevel(): PermissionLevel {
    return this.permissionLevel;
  }

  /** Switch permission level. Called by the `/permission` command. */
  setPermissionLevel(level: PermissionLevel): void {
    this.permissionLevel = level;
  }

  /**
   * Record the page as it stands at the moment the model reads it, so a later
   * write can be checked against it.
   *
   * Called by the loop whenever the model takes a snapshot. It deliberately
   * does **not** accept the model's snapshot text, even though the loop has it
   * in hand and passing it would save a probe.
   *
   * The reason is a regression this caused: the two snapshot forms disagree
   * about the same untouched element. Text renders a container's inner content
   * where JSON reports its accessible name —
   *
   *   text  @e5  {role:"generic", name:"使用LazGlobal账号登录"}
   *   json  @e5  {role:"generic", name:""}
   *
   * — so recording from text and checking against JSON made every such element
   * compare unequal to itself, and ordinary clicks were refused as "the element
   * changed". Both sides of a comparison must come from one source; this is it.
   *
   * Cost: one probe per model snapshot. Paid deliberately.
   */
  async witnessPage(signal?: AbortSignal): Promise<void> {
    // Columns come along here because this is the "before" side of every later
    // comparison. Without them the witness remembers twenty-one cells that are
    // all `textbox "请输入"`, and a check against that can only ever agree.
    // Pages without column headers pay nothing: `resolveColumns` returns empty
    // and this is the plain ref map.
    this.witness.record(await this.perception.refMapWithColumns(signal));
  }

  /**
   * Request a batch of writes. Shows one card for all N, but each write still
   * gets its own credential, its own freshness check, its own readback.
   *
   * "Batch the ask, not the bind": one human decision covers every item, but
   * each item is still individually checked and verified. The first failure
   * stops the batch — no rollback, which matches the single-write path (see
   * PRODUCT.md, the `intent` failure class).
   *
   * Only value-writing verbs (`fill`, `type`, `select`, `clear`, `upload`) are
   * batchable. These are the verbs proven not to restructure the DOM mid-batch:
   * 8 sequential `fill`s landed 8/8 with no intermediate snapshot, and a
   * sibling row prepended mid-batch left already-held refs pointing at their
   * original elements. `click` is excluded because it explores — opening
   * dropdowns, expanding rows — which is exactly what reshuffles refs
   * underneath a batch that assumes they hold still.
   *
   * `purpose` is optional and batch-wide; individual items do not carry their
   * own purposes here (the batch card collapses repetition rather than showing
   * forty near-identical lines).
   */
  async requestBatchWrite(
    commands: ReadonlyArray<readonly string[]>,
    purpose: string | undefined,
    signal?: AbortSignal,
  ): Promise<VerifiedChannelOutcome[]> {
    if (commands.length === 0) {
      return [];
    }

    // Only value-writing verbs are batchable. This is load-bearing: the
    // measurement that says "refs hold still across a batch" only tested these
    // five, and `click` is deliberately excluded (see the doc comment above).
    const { VALUE_WRITING_VERBS } = await import('./refFreshness.js');
    for (const cmd of commands) {
      const verb = cmd[0];
      if (!verb || !VALUE_WRITING_VERBS.has(verb)) {
        return [
          {
            kind: 'refused',
            message:
              `Batch contains non-batchable verb "${verb}". Only fill, type, select, ` +
              `clear, and upload can be batched. Run "${verb}" separately.`,
          },
        ];
      }
    }

    // Pre-flight every item: freshness, type, probe for intent. Fail-fast on
    // any pre-flight refusal — if the third item's ref is stale, telling the
    // user "approved 2, refused 1, ignored 37" is asking them to re-derive what
    // you should have checked before the card.
    const intents: WriteIntent[] = [];
    for (const command of commands) {
      const freshness = await checkRefFreshness(command, this.witness, this.perception, signal);
      if (!freshness.fresh) {
        return [{ kind: 'refused', reason: 'stale_ref', message: freshness.reason }];
      }

      const validation = await validateElementType(command, this.perception, signal);
      if (!validation.valid) {
        const nearbyTextboxes = await findNearbyTextboxes(this.perception, signal);
        let message = validation.reason;
        if (validation.suggestions && validation.suggestions.length > 0) {
          message += '\n\nSuggestions:\n' + validation.suggestions.map(s => `  - ${s}`).join('\n');
        }
        if (nearbyTextboxes.length > 0) {
          message +=
            '\n\nNearby textboxes you might have meant:\n' +
            nearbyTextboxes.map(t => `  - ${t}`).join('\n');
        }
        return [{ kind: 'refused', reason: 'element_type_mismatch', message }];
      }

      const probeResult = await this.probeForIntent(command, undefined, signal);
      if (!probeResult.ok) {
        return [
          {
            kind: 'refused',
            message: `Could not inspect page before write: ${probeResult.reason}`,
          },
        ];
      }
      intents.push(probeResult.intent);
    }

    // Decide whether to ask. Any sensitive item raises the whole batch to strong.
    const anySensitive = intents.some((i) => i.sensitivity?.level === 'sensitive');
    const decision = this.decide(anySensitive ? 'sensitive' : 'ordinary');
    let approvalMode: ApprovalMode = 'auto';

    if (decision.ask) {
      approvalMode = 'human';
      this.onBeforeAsk();

      const result = await askBatchConfirmation(
        intents,
        purpose,
        this.ask,
        decision.strength!,
      );

      if (result.decision !== 'approved') {
        if (result.correction) {
          this.onCorrection(result.correction, batchSummary(intents, purpose));
        }
        const correction = result.correction ? ` The user typed: "${result.correction}"` : '';
        return [
          {
            kind: 'refused',
            reason: 'not_approved',
            message:
              'The user did not approve this batch, so the page was not touched. ' +
              (correction
                ? `${correction} — take that as an instruction.`
                : 'Ask them what to do instead, or propose a different action.'),
          },
        ];
      }
    } else {
      const summary = `${commands.length} writes (batch, auto-approved)`;
      this.onAutoApproved(summary);
    }

    // Approved or auto-approved: issue one credential per item, execute, readback, judge.
    const pageDigest = await this.getPageDigest(signal);
    const outcomes: VerifiedChannelOutcome[] = [];

    for (let i = 0; i < commands.length; i++) {
      const command = commands[i]!;
      const intent = intents[i]!;

      const targetColumn = columnOf(this.witness, command[1]);
      const boundTarget = intent.targetLabel ?? command.join(' ');

      const credential = createCredential({
        target: targetColumn
          ? `${boundTarget} in column "${targetColumn}"`
          : boundTarget,
        columnVerified: targetColumn !== undefined,
        pageDigest,
        before: intent.before,
        after: intent.after,
        approvalMode,
        permissionLevel: this.permissionLevel,
        sensitivity: intent.sensitivity!.level,
        ...(intent.sensitivity!.reason ? { sensitivityReason: intent.sensitivity!.reason } : {}),
      });

      const outcome = await this.channel.write(command, credential, signal);

      if (outcome.kind === 'refused') {
        outcomes.push(outcome);
        break; // First failure stops the batch; no rollback.
      }

      const readback = await readbackTarget(this.perception, command, signal);
      const verdict = judge(
        command,
        outcome.result,
        { target: intent.targetLabel, before: intent.before, after: intent.after },
        readback,
      );

      outcomes.push({ ...outcome, verdict });

      // Stop on first failure. No rollback — same rule as the single-write path.
      if (verdict && !verdict.ok) {
        break;
      }
    }

    return outcomes;
  }

  /**
   * Gate a capability-owned manifest: preflight, card, fresh preflight,
   * one-use credential, write, and independent readback.
   *
   * Capability code may describe how to locate its cells but cannot construct
   * this credential or bypass the second preflight. The binding is an exact
   * snapshot of the artifact identity, target set, before values, and page.
   */
  async requestCompositeWrite(
    invocation: CapabilityInvocation,
    purpose: string | undefined,
    signal?: AbortSignal,
  ): Promise<VerifiedChannelOutcome> {
    const prepared = await this.capabilityRuntime.prepareCompositeWrite(invocation, signal);
    if (!prepared.ok) return { kind: 'refused', reason: 'capability-preflight-failed', message: prepared.message };

    let plan = prepared.plan;
    if (plan.targets.length === 0) {
      const skipped = plan.skips.length ? ` ${plan.skips.length} requested cells were skipped without clicking.` : '';
      return { kind: 'refused', reason: 'no-supported-text-cells', message: `No writable text cells were found.${skipped}` };
    }

    const intents: WriteIntent[] = plan.targets.map((target) => {
      const fieldLabel = target.slot === 0 ? target.column : `${target.column}[${target.slot + 1}]`;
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
    const intentional = plan.intentionalSkips;
    const skipNote = [
      intentional.length ? `Leaving these columns untouched without clicking: ${intentional.join(', ')}.` : '',
      plan.skips.length ? `${plan.skips.length} requested non-text, readonly, or ambiguous cells will also be skipped without clicking.` : '',
    ].filter(Boolean).join(' ');
    const fullPurpose = [purpose?.trim() || invocation.operation.progress, skipNote]
      .filter(Boolean)
      .join(' ');

    const anySensitive = intents.some((intent) => intent.sensitivity?.level === 'sensitive');
    const decision = this.decide(anySensitive ? 'sensitive' : 'ordinary');
    let approvalMode: ApprovalMode = 'auto';
    if (decision.ask) {
      approvalMode = 'human';
      this.onBeforeAsk();
      const result = await askBatchConfirmation(intents, fullPurpose, this.ask, decision.strength!);
      if (result.decision !== 'approved') {
        if (result.correction) this.onCorrection(result.correction, batchSummary(intents, fullPurpose));
        return {
          kind: 'refused',
          reason: 'not_approved',
          message: 'The user did not approve this capability manifest, so the page was not touched.',
        };
      }
    } else {
      this.onAutoApproved(`${plan.targets.length} capability writes (auto-approved)`);
    }

    // Recreate the whole manifest after the card. A matching URL is not enough:
    // a virtual row, its old value, or the artifact identity may have changed.
    const refreshed = await this.capabilityRuntime.prepareCompositeWrite(invocation, signal);
    if (!refreshed.ok || refreshed.plan.binding !== plan.binding) {
      return {
        kind: 'refused',
        reason: 'page-changed-after-approval',
        message: 'The page or approved capability manifest changed after preflight. Nothing was written.',
      };
    }
    plan = refreshed.plan;
    const pageDigest = await this.getPageDigest(signal);
    if (pageDigest !== plan.url) {
      return { kind: 'refused', reason: 'page-changed-after-approval', message: 'The page changed after preflight. Nothing was written.' };
    }
    const credential = createCredential({
      target: `capability-manifest:${plan.binding}`,
      columnVerified: true,
      pageDigest,
      before: plan.targets.map((target) => ({ row: target.row, column: target.column, slot: target.slot, value: target.before })),
      after: plan.targets.map((target) => ({ row: target.row, column: target.column, slot: target.slot, value: target.after })),
      approvalMode,
      permissionLevel: this.permissionLevel,
      sensitivity: anySensitive ? 'sensitive' : 'ordinary',
    });
    return this.capabilityRuntime.applyCompositeWrite(plan, credential, signal);
  }

  /**
   * Request a write operation. Shows confirmation card to the user when required.
   *
   * Returns the same shape as channel.read() so the kernel can treat it uniformly.
   *
   * `purpose` is the model's one-line statement of what it is doing, threaded
   * from the tool call's `purpose` field. The card needs it because the card is
   * now the only place the user is asked — the model no longer asks in prose
   * first — so the concrete sentence has to land here.
   */
  async requestWrite(
    command: readonly string[],
    purpose: string | undefined,
    signal?: AbortSignal,
  ): Promise<VerifiedChannelOutcome> {
    if (command.length === 0) {
      return {
        kind: 'refused',
        message: 'Write command cannot be empty.',
      };
    }

    const verb = command[0];

    // Is the target still the element the model chose? This runs first: if the
    // ref now points somewhere else, everything downstream — the type check,
    // the before-value, the card, the readback — is describing the wrong
    // element, and each one would confirm the write against it.
    const freshness = await checkRefFreshness(command, this.witness, this.perception, signal);
    if (!freshness.fresh) {
      return { kind: 'refused', reason: 'stale_ref', message: freshness.reason };
    }

    // Validate element type matches the operation
    const validation = await validateElementType(command, this.perception, signal);
    if (!validation.valid) {
      // Find nearby textboxes to suggest
      const nearbyTextboxes = await findNearbyTextboxes(this.perception, signal);

      let message = validation.reason;

      if (validation.suggestions && validation.suggestions.length > 0) {
        message += '\n\nSuggestions:\n' + validation.suggestions.map(s => `  - ${s}`).join('\n');
      }

      if (nearbyTextboxes.length > 0) {
        message += '\n\nNearby textboxes you might have meant:\n' +
                   nearbyTextboxes.map(t => `  - ${t}`).join('\n');
      }

      return {
        kind: 'refused',
        reason: 'element_type_mismatch',
        message,
      };
    }

    // Probe the page to get current state. probe() is read-only, no credential needed.
    const probeResult = await this.probeForIntent(command, purpose, signal);
    if (!probeResult.ok) {
      return {
        kind: 'refused',
        message: `Could not inspect page before write: ${probeResult.reason}`,
      };
    }

    const intent = probeResult.intent;
    const sensitivity = intent.sensitivity!;
    // The target's role, resolved once during the probe above. It decides
    // whether this write has a readable state at all — see `readbackState`.
    const role = probeResult.role;

    // Decide whether to ask, based on permission level and sensitivity.
    const decision = this.decide(sensitivity.level);
    let approvalMode: ApprovalMode = 'auto';

    if (decision.ask) {
      approvalMode = 'human';
      // Stop the spinner before the card, so the question is the last thing on
      // screen rather than sitting under a "Working" line that never resolves.
      this.onBeforeAsk();

      const result = await askConfirmation(intent, this.ask, decision.strength);

      if (result.decision !== 'approved') {
        // Report the correction before returning. What the user typed here is
        // the clearest statement of intent the system ever gets — they took the
        // trouble to override a specific proposal — and until now it was used
        // once and dropped when the session ended.
        if (result.correction) {
          this.onCorrection(result.correction, cardSummary(intent));
        }
        const correction = result.correction
          ? ` The user typed: "${result.correction}"`
          : '';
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
      // Auto-approved. Tell the user what just ran with nobody asking.
      const summary = [
        `${verb} ${intent.targetLabel ?? command[1] ?? '?'}`,
        intent.after !== undefined ? ` → ${display(intent.after)}` : '',
        sensitivity.level === 'sensitive' ? ` (${sensitivity.reason})` : '',
      ]
        .filter(Boolean)
        .join('');
      this.onAutoApproved(summary);
    }

    // Either approved or auto-approved: issue credential and execute.
    const pageDigest = await this.getPageDigest(signal);

    // What column is the target in? On a table this is the difference between
    // binding to "this cell" and binding to a string every cell in the row
    // shares. The witness already measured it when the model snapshotted, so
    // this is a lookup rather than another round of geometry.
    const targetColumn = columnOf(this.witness, command[1]);
    const boundTarget = intent.targetLabel ?? command.join(' ');

    const credential = createCredential({
      target: targetColumn
        ? `${boundTarget} in column "${targetColumn}"`
        : boundTarget,
      columnVerified: targetColumn !== undefined,
      pageDigest,
      before: intent.before,
      after: intent.after,
      approvalMode,
      permissionLevel: this.permissionLevel,
      sensitivity: sensitivity.level,
      ...(sensitivity.reason ? { sensitivityReason: sensitivity.reason } : {}),
    });

    // The target's own state, read immediately before the write.
    //
    // This is the click-family counterpart to `intent.before`, and it is read
    // here rather than in `probeForIntent` so it describes the page as it stands
    // at the moment of execution — the card may have sat on screen for a while.
    //
    // Two probes at most, and only for a stateful control: see
    // `readbackState`. A plain button reads nothing and costs nothing.
    const stateBefore = await readbackState(
      this.perception,
      command,
      probeResult.role,
      signal,
    );

    const outcome = await this.channel.write(command, credential, signal);

    // Look at the page before reporting. A write that exits 0 has only told us
    // the command was accepted, which is not the same as the value having
    // changed — a readonly field answers "✓ Done" and stays as it was, or
    // blanks itself. The user approved a specific change; whether that change
    // is what the page now holds is a question only the page can answer.
    if (outcome.kind === 'refused') return outcome;

    const readback = await readbackTarget(this.perception, command, signal);

    // The same state, read again. A click that reported success and moved
    // nothing shows up as two identical readings — which is the one failure
    // upstream cannot report: `fill` into a removed node and `click` that
    // missed both come back `{"success":true,"error":null}`.
    const stateAfter = stateBefore.attempted
      ? await readbackState(this.perception, command, probeResult.role, signal)
      : stateBefore;

    // Judgeable only when *both* sides were read. A click that navigated away
    // leaves nothing to read afterward, and "we could not look again" is not
    // evidence the click failed — same fail-open rule as `value` and `box`.
    const stateChange =
      stateBefore.attempted && stateAfter.attempted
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

  /**
   * Choose an option from a custom dropdown: open it, pick by name, confirm.
   *
   * One model round-trip for what was four. The shape it replaces was measured
   * on a real run: `click` trigger → `snapshot` → `click` option → `snapshot`,
   * repeated per row, and `snapshot → click` alone averaged 23.0s across 72
   * occurrences in one real repeated-control workflow.
   *
   * **Why this cannot be two model calls.** The option's ref does not exist
   * until the dropdown is open, so the model cannot name it in the same
   * response that opens it. That is not a limitation of the tool surface — it is
   * the page. Which is why the snapshots here happen *inside* our code, where
   * they cost one command each, instead of between model turns, where each one
   * costs a full round-trip plus the context of a 21 KB snapshot.
   *
   * **The invariants are untouched, and the reason is the same as the batch
   * card's:** one human decision releases N credentials, but each click still
   * gets its own credential, bound to its own target and its own page state at
   * issue time, void after one use. #1, #2, #3, #4 hold per click.
   *
   * **The option is addressed by name, and the address proves itself.** The
   * model says "普货"; this resolves it against the open dropdown and requires
   * exactly one match. Zero or several is a refusal, not a guess — an address
   * that cannot verify itself is the thing `refFreshness` exists to catch, and
   * inventing one here would walk around that check rather than satisfy it.
   *
   * **Refs are renumbered when this returns**, because the internal snapshots
   * rebind every `@eN` to document order (measured against agent-browser 0.31.1:
   * after `snapshot`, a held `@e5` addressed a freshly-prepended row rather than
   * the element it was chosen for). So the fresh snapshot is re-witnessed here
   * and handed back as the result — the model gets usable refs without paying
   * for another look, and `RefWitness` agrees with what it was handed.
   *
   * First failure stops the sequence and nothing is rolled back, matching
   * `requestBatchWrite` and PRODUCT.md's `intent` failure class.
   */
  async requestChoose(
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

    // What the trigger is, for the card and for sensitivity. `click` is outside
    // the freshness check by design (see refFreshness.ts: clicking is how a page
    // is explored, and gating it made dropdowns unreachable), so this is a
    // description, not a gate.
    const description = await this.perception.describe(trigger, signal);
    const triggerLabel = description?.label ?? trigger;

    // Both halves are classified: a trigger reading "操作" with an option
    // reading "删除" is a deletion, and only the option says so.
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
    const sensitivity =
      triggerSensitivity.level === 'sensitive' ? triggerSensitivity : optionSensitivity;

    const intent: WriteIntent = {
      verb: 'choose',
      args: ['choose', trigger, spec.option],
      targetLabel: triggerLabel,
      before: description?.label ?? null,
      after: spec.option,
      purpose,
      sensitivity,
    };

    const decision = this.decide(sensitivity.level);
    let approvalMode: ApprovalMode = 'auto';

    if (decision.ask) {
      approvalMode = 'human';
      this.onBeforeAsk();
      const result = await askConfirmation(intent, this.ask, decision.strength!);
      if (result.decision !== 'approved') {
        if (result.correction) {
          this.onCorrection(result.correction, cardSummary(intent));
        }
        const correction = result.correction
          ? ` The user typed: "${result.correction}"`
          : '';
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
      this.onAutoApproved(`choose ${triggerLabel} → ${spec.option}`);
    }

    const steps: string[] = [];

    // (1) Record what's on the page before the click, so we can tell what appeared.
    // This is the "before" side of the diff that finds newly-opened elements.
    const beforeIdentities = await this.snapshotIdentities(signal);
    if (beforeIdentities.length === 0) {
      return this.chooseFailed(steps, 'The page could not be read before opening.', signal);
    }

    // (2) Open the dropdown.
    const opened = await this.clickStep(
      ['click', trigger],
      triggerLabel,
      spec.option,
      approvalMode,
      sensitivity,
      description?.role,
      signal,
    );
    steps.push(`open ${triggerLabel}`);
    if (opened.kind === 'refused') return this.chooseFailed(steps, opened.message, signal);

    // (2) The open step's verdict used to check aria-expanded, which modal
    // dropdowns do not set. Now we poll until the option appears, which handles
    // both the "did it open?" check and the async rendering race. The dialog
    // chrome (heading, buttons) may appear before the options, so we keep
    // polling until we find the option or timeout.
    const pollStart = Date.now();
    const pollTimeout = 2000;
    let appeared = await this.pollForNewElements(beforeIdentities, pollTimeout, signal);
    let option = appeared.length > 0 ? this.resolveInNewElements(appeared, spec.option) : null;

    while (!option?.ok && Date.now() - pollStart < pollTimeout) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      appeared = await this.pollForNewElements(beforeIdentities, 100, signal);
      if (appeared.length > 0) {
        option = this.resolveInNewElements(appeared, spec.option);
      }
    }

    if (!option || !option.ok) {
      return this.chooseFailed(
        steps,
        option?.reason ??
          'Nothing appeared after clicking the trigger. The dropdown may not have opened.',
        signal,
      );
    }

    const picked = await this.clickStep(
      ['click', `@${option.ref}`],
      `option "${option.name}"`,
      spec.option,
      approvalMode,
      sensitivity,
      option.role,
      signal,
    );
    steps.push(`pick ${option.name}`);
    if (picked.kind === 'refused') return this.chooseFailed(steps, picked.message, signal);

    // (4) The confirm button, resolved the same way: within the elements that
    // appeared when the dropdown opened.
    if (spec.confirm?.trim()) {
      const confirm = this.resolveInNewElements(appeared, spec.confirm);
      if (!confirm.ok) return this.chooseFailed(steps, confirm.reason, signal);

      const confirmed = await this.clickStep(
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
        return this.chooseFailed(steps, confirmed.message, signal);
      }
    }

    // The page as it stands now, re-witnessed so the witness agrees with the
    // refs the model is about to be handed. This is the observation the model
    // judges the result by — it is why no separate readback is attempted on the
    // trigger, whose ref the internal snapshots have already renumbered.
    const fresh = await this.freshSnapshot(signal);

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
        permissionLevel: this.permissionLevel,
        sensitivity: sensitivity.level,
        ...(sensitivity.reason ? { sensitivityReason: sensitivity.reason } : {}),
      },
      verdict: {
        ok: true,
        observed: `${steps.join(', ')} — the snapshot below is the page as it now stands`,
      },
    };
  }

  /**
   * One click inside a composite: its own credential, its own state check.
   *
   * Separate from `requestWrite` because the card was already answered for the
   * whole sequence. Everything downstream of the card is identical — credential
   * per click, bound to that click's target and the page digest at issue time,
   * consumed once, then verified against the control's own state.
   */
  private async clickStep(
    command: readonly string[],
    boundTarget: string,
    approvedValue: string,
    approvalMode: ApprovalMode,
    sensitivity: { level: 'ordinary' | 'sensitive'; reason?: SensitivityReason },
    role: string | undefined,
    signal?: AbortSignal,
  ): Promise<VerifiedChannelOutcome> {
    const credential = createCredential({
      target: boundTarget,
      pageDigest: await this.getPageDigest(signal),
      before: null,
      after: approvedValue,
      approvalMode,
      permissionLevel: this.permissionLevel,
      sensitivity: sensitivity.level,
      ...(sensitivity.reason ? { sensitivityReason: sensitivity.reason } : {}),
    });

    const stateBefore = await readbackState(this.perception, command, role, signal);
    const outcome = await this.channel.write(command, credential, signal);
    if (outcome.kind === 'refused') return outcome;

    const stateAfter = stateBefore.attempted
      ? await readbackState(this.perception, command, role, signal)
      : stateBefore;

    const verdict = judge(command, outcome.result, undefined, undefined, {
      attempted: stateBefore.attempted && stateAfter.attempted,
      ...(role ? { role } : {}),
      ...(stateBefore.state ? { before: stateBefore.state } : {}),
      ...(stateAfter.state ? { after: stateAfter.state } : {}),
    });

    return { ...outcome, verdict };
  }

  /**
   * Find one element by the name it shows, and require it to be the only one.
   *
   * The self-verifying half of "the model names, code addresses". A name that
   * matches nothing, or matches several, is refused — because the alternative is
   * picking one and being right by luck, which is how a price lands in the wrong
   * country's column. `count === 1` is the same judgement the address derivation
   * uses, applied to a name instead of a position.
   *
   * Whitespace is normalised before comparing: the real page renders 「确 定」
   * with a space inside it, and a check that failed on that would refuse the
   * confirm button on every modal.
   */
  private async resolveByName(
    name: string,
    signal?: AbortSignal,
  ): Promise<
    | { ok: true; ref: string; name: string; role: string }
    | { ok: false; reason: string }
  > {
    const wanted = squash(name);
    const refs = await this.perception.refMap(signal);
    if (refs.size === 0) {
      return { ok: false, reason: 'The page could not be read after opening the dropdown.' };
    }

    const hits = [...refs].filter(([, id]) => squash(id.name) === wanted);

    if (hits.length === 1) {
      const [ref, id] = hits[0]!;
      return { ok: true, ref, name: id.name, role: id.role };
    }

    if (hits.length === 0) {
      const names = [...refs]
        .map(([, id]) => id.name)
        .filter((n) => n.trim())
        .slice(0, 12);
      return {
        ok: false,
        reason:
          `Nothing on the page reads "${name}". What is showing: ` +
          `${names.join(', ') || '(no named elements)'}. ` +
          `Take ["snapshot","-i"] and choose from what is actually there.`,
      };
    }

    return {
      ok: false,
      reason:
        `"${name}" matches ${hits.length} elements, so there is no way to tell which ` +
        `one you meant. Take ["snapshot","-i"] and click the one you want by its ref.`,
    };
  }

  /**
   * Report a composite that stopped partway, with the page as it now stands.
   *
   * The steps that did run are named, because the page is in whatever state
   * they left it and the model has to reason from there rather than assume
   * nothing happened. No rollback: PRODUCT.md's `intent` class says a page that
   * moved somewhere unapproved is the user's call, not ours to undo.
   */
  private async chooseFailed(
    steps: readonly string[],
    reason: string,
    signal?: AbortSignal,
  ): Promise<VerifiedChannelOutcome> {
    const done = steps.length > 0 ? `Completed: ${steps.join(' → ')}. ` : '';
    const fresh = await this.freshSnapshot(signal);
    return {
      kind: 'refused',
      reason: 'choose_failed',
      message:
        `${done}The sequence stopped: ${reason}` +
        (fresh ? `\n\nThe page as it now stands:\n${fresh}` : ''),
    };
  }

  /**
   * Capture the identity of every element on the page, in tree order.
   *
   * This is the "before" side of the diff that finds what appeared when a
   * dropdown opened. Tree order matters: the diff algorithm needs a stable
   * sequence to compare against, and ref IDs renumber across snapshots (measured:
   * 18 of 19 refs kept their numbers but changed identity when a modal opened).
   *
   * Returns an array of `{ref, role, name}` in the order `snapshot -i` reports
   * them, which is document order. Empty array when the page cannot be read.
   */
  private async snapshotIdentities(
    signal?: AbortSignal,
  ): Promise<Array<{ ref: string; role: string; name: string }>> {
    try {
      const outcome = await this.channel.probe(['snapshot', '-i'], signal);
      if (outcome.kind === 'refused') return [];

      // Probe returns JSON with data.snapshot holding the text form.
      let snapshotText = '';
      try {
        const parsed = JSON.parse(outcome.result.stdout) as {
          data?: { snapshot?: unknown };
        };
        if (parsed?.data?.snapshot && typeof parsed.data.snapshot === 'string') {
          snapshotText = parsed.data.snapshot;
        }
      } catch {
        // Not JSON, treat the whole stdout as the snapshot text.
        snapshotText = outcome.result.stdout;
      }

      if (!snapshotText) return [];

      const out: Array<{ ref: string; role: string; name: string }> = [];
      for (const line of snapshotText.split('\n')) {
        // Match the text form's ref annotation: `[ref=e4]` or `[level=1, ref=e1]`.
        // Whitespace around the ref varies; attributes may precede it.
        const refMatch = /\bref=(e\d+)\b/.exec(line);
        if (!refMatch) continue;

        // Role and name from the same line. Role is the first word after stripping
        // leading dashes and whitespace; name is the quoted string, if any.
        const trimmed = line.replace(/^\s*-?\s*/, '');
        const roleMatch = /^([a-z]+)\b/.exec(trimmed);
        const nameMatch = /"((?:[^"\\]|\\.)*)"/.exec(trimmed);

        out.push({
          ref: refMatch[1]!,
          role: roleMatch?.[1] ?? '',
          name: nameMatch ? nameMatch[1]!.replace(/\\(.)/g, '$1') : '',
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  /**
   * Poll until new elements appear, or the timeout expires.
   *
   * "New" means absent from `before`, compared by identity (role and name), not
   * by ref ID — ref IDs renumber across snapshots, so a ref-ID diff would report
   * most of the page as new when only the dropdown's contents actually appeared.
   *
   * Returns the newly-appeared elements, each with its current ref ID from the
   * snapshot that found it. Empty array if nothing appeared within `timeoutMs`.
   */
  private async pollForNewElements(
    before: Array<{ ref: string; role: string; name: string }>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Array<{ ref: string; role: string; name: string }>> {
    const start = Date.now();
    const beforeSet = new Set(before.map((e) => `${e.role}\x00${e.name}`));

    debugLog(`[pollForNewElements] starting poll, before has ${before.length} elements`);
    let attempts = 0;
    while (Date.now() - start < timeoutMs) {
      if (signal?.aborted) return [];

      const now = await this.snapshotIdentities(signal);
      attempts++;

      debugLog(`[pollForNewElements] attempt ${attempts}: got ${now.length} elements`);

      // Empty snapshot means the page could not be read; keep trying rather than
      // treating it as "nothing appeared".
      if (now.length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }

      const appeared = now.filter((e) => !beforeSet.has(`${e.role}\x00${e.name}`));

      debugLog(`[pollForNewElements] attempt ${attempts}: ${appeared.length} new elements`);
      if (appeared.length > 0) {
        debugLog(`[pollForNewElements] found ${appeared.length} new after ${attempts} attempts`);
        return appeared;
      }

      // Poll every 100ms. Short enough to catch async renders, long enough not
      // to flood the browser with snapshots.
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    debugLog(`[pollForNewElements] timeout after ${attempts} attempts, found nothing new`);
    return [];
  }

  /**
   * Find one element by name within a scoped set, and require it to be unique.
   *
   * This replaces `resolveByName`'s whole-page lookup inside `requestChoose`.
   * The scope is the set of elements that appeared when the dropdown opened, so
   * row 1's trigger and cell — which now read the selected value — are excluded.
   *
   * Two-tier matching: exact first, then contains. The second tier handles
   * options with suffixes ("普货（推荐）") or interior whitespace that the page
   * renders but the model does not see in the label it was given.
   */
  private resolveInNewElements(
    scope: Array<{ ref: string; role: string; name: string }>,
    wanted: string,
  ): { ok: true; ref: string; name: string; role: string } | { ok: false; reason: string } {
    const normalized = squash(wanted);

    // Exact match first.
    const exact = scope.filter((e) => squash(e.name) === normalized);
    if (exact.length === 1) {
      return { ok: true, ref: exact[0]!.ref, name: exact[0]!.name, role: exact[0]!.role };
    }

    // Contains match as fallback, for options with suffixes or spacing variants.
    const contains = scope.filter((e) => squash(e.name).includes(normalized));
    if (contains.length === 1) {
      return { ok: true, ref: contains[0]!.ref, name: contains[0]!.name, role: contains[0]!.role };
    }

    // Zero or multiple matches: refuse.
    if (exact.length === 0 && contains.length === 0) {
      const showing = scope
        .map((e) => e.name)
        .filter((n) => n.trim())
        .slice(0, 12);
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
        `${hits.map((e) => `@${e.ref} ${e.role} "${e.name}"`).join(', ')}. ` +
        `There is no way to tell which one you meant.`,
    };
  }

  /**
   * Report a composite that stopped partway, with the page as it now stands.
   *
   * The steps that did run are named, because the page is in whatever state
   * they left it and the model has to reason from there rather than assume
   * nothing happened. No rollback: PRODUCT.md's `intent` class says a page that
   * moved somewhere unapproved is the user's call, not ours to undo.
   */
  /**
   * A snapshot taken for the model, with the witness updated to match.
   *
   * Both halves matter. The model needs refs it can use, and `RefWitness` has to
   * hold the same sighting or the next write is checked against a page nobody
   * looked at. Returns '' when the page cannot be read — the caller's message is
   * still true without it.
   */
  private async freshSnapshot(signal?: AbortSignal): Promise<string> {
    try {
      const observation = await this.perception.structure(signal);
      await this.witnessPage(signal);
      return observation.text.trim();
    } catch {
      return '';
    }
  }

  /**
   * Decide whether to ask, and how hard.
   *
   * The permission level decides "should this run silently", and the answer is
   * always no at `default`. Sensitivity decides "how hard to ask" when it does
   * not run silently.
   */
  private decide(
    sensitivity: 'ordinary' | 'sensitive',
  ): { ask: boolean; strength?: ConfirmStrength } {
    switch (this.permissionLevel) {
      case 'default':
        // Every write is asked about. Sensitive ones are asked harder.
        return {
          ask: true,
          strength: sensitivity === 'sensitive' ? 'strong' : 'confirm',
        };
      case 'accept-writes':
        // Ordinary writes run silently. Sensitive ones are still asked, hard.
        return sensitivity === 'sensitive'
          ? { ask: true, strength: 'strong' }
          : { ask: false };
      case 'full-access':
        // Nothing is asked. This is the mode the startup banner warns about.
        return { ask: false };
    }
  }

  /**
   * Inspect the page to extract before/after values for the confirmation card.
   *
   * This is best-effort: if we can't extract structured values, we still show
   * the confirmation card with whatever we have.
   *
   * `purpose` is threaded from the tool call so the card can show it. Without it
   * the card reads as `fill / @e2 / 5999 → 5499`, which is true but unreadable
   * to someone who is not a programmer.
   */
  private async probeForIntent(
    command: readonly string[],
    purpose: string | undefined,
    signal?: AbortSignal,
  ): Promise<
    | { ok: true; intent: WriteIntent; role?: string }
    | { ok: false; reason: string }
  > {
    // Read the field's current value before asking. Two things depend on it:
    // the card shows the user what they are replacing rather than only what it
    // becomes, and the same value goes into the credential so the write can be
    // judged afterward against what the page actually held.
    //
    // A probe that cannot run is not a reason to refuse the write — the user
    // can still decide from the verb and target. The card says "(unknown)" and
    // the judge treats the result as unverified rather than as a failure.
    const before = await readbackTarget(this.perception, command, signal);

    // Resolve the target's accessible name so the card can show "Price" instead
    // of "@e2". One probe, best-effort. If it fails the card falls back to the
    // raw ref, which is worse to read but still truthful.
    const target = command[1];
    const description = target ? await this.perception.describe(target, signal) : undefined;
    const targetLabel = description?.label;

    const sensitivity = classifySensitivity({
      verb: command[0]!,
      args: command,
      ...(targetLabel ? { targetLabel } : {}),
    });

    return {
      ok: true,
      // The role rides along so the caller can read the target's *state* before
      // the write. `describe` already resolved it, so this costs nothing; asking
      // again after the write would be asking about a page that has moved.
      ...(description?.role ? { role: description.role } : {}),
      intent: {
        verb: command[0]!,
        args: command,
        targetLabel,
        before: before.attempted ? before.value : null,
        after: this.extractAfterValue(command),
        purpose,
        sensitivity,
      },
    };
  }

  /**
   * Extract the "after" value from write commands that set values.
   */
  private extractAfterValue(command: readonly string[]): unknown {
    const verb = command[0];

    // Commands that set values: fill, type, select, etc.
    // The value is usually the last argument (or the one after the selector).
    if ((verb === 'fill' || verb === 'type') && command.length > 2) {
      return command[2];
    }

    if (verb === 'select' && command.length > 2) {
      return command.slice(2).join(', '); // select can take multiple values
    }

    // For other writes (click, check, etc.), there's no "after" value
    return undefined;
  }

  /**
   * Get a digest of the current page state to bind in the credential.
   *
   * For now, use the page URL as the digest. Future: snapshot hash.
   */
  private async getPageDigest(signal?: AbortSignal): Promise<string> {
    const url = await this.perception.currentUrl(signal);
    return url || '(unknown)';
  }

  /**
   * Classify the risk level of a write operation.
   *
   * Used for audit log annotation. Does not affect whether the write is gated
   * (all writes are gated in this architecture).
   */
  classifyRisk(command: readonly string[]): RiskLevel {
    const verb = command[0];

    // High risk: destructive actions
    if (verb === 'close' || verb === 'cookies' || verb === 'storage') {
      return 'high';
    }

    // Medium risk: data entry
    if (verb === 'fill' || verb === 'type' || verb === 'upload') {
      return 'medium';
    }

    // Low risk: navigation and interaction
    return 'low';
  }

  /**
   * One line describing what the current level means, for the banner and for
   * `/permission`. The user is told what changed, not handed an enum.
   */
  describeLevel(level: PermissionLevel = this.permissionLevel): string {
    switch (level) {
      case 'default':
        return 'every change asks you first.';
      case 'accept-writes':
        return 'ordinary changes run without asking; payments, deletions, and credentials still ask.';
      case 'full-access':
        return 'nothing asks you, including payments, deletions, and credentials.';
    }
  }
}

function display(value: unknown): string {
  const text = String(value);
  return text.trim() === '' ? '(empty)' : text;
}

/**
 * Collapse whitespace and case, for comparing a name the model typed against a
 * name the page renders.
 *
 * The real page renders its confirm button as 「确 定」 — two characters with a
 * space between them, which is a typographic convention, not part of the label.
 * A model asked to name that button will write 「确定」, and an exact comparison
 * would refuse the confirm on every modal. Inner whitespace goes entirely rather
 * than being folded to one space, because CJK labels carry no word boundaries
 * for a single space to mean anything.
 */
function squash(name: string): string {
  return name.replace(/\s+/g, '').toLowerCase();
}

/**
 * The column the witness recorded for this target, if it recorded one.
 *
 * Read from the witness rather than measured again: the witness holds the page
 * as the model saw it when it chose this ref, which is the state the approval
 * is about. Measuring now would describe a page the user never looked at.
 */
function columnOf(witness: RefWitness, target: string | undefined): string | undefined {
  const match = target ? /^@?(e\d+)$/.exec(target.trim()) : null;
  return match ? witness.get(match[1]!)?.column : undefined;
}

/**
 * One line describing what the card proposed, for the correction listener.
 *
 * A correction is not interpretable on its own — "use the full name" means
 * nothing without the proposal it rejected — so what was on the card travels
 * with it. Prefers the model's `purpose`, which is the sentence the user
 * actually read, and falls back to the mechanics when there is none.
 */
function cardSummary(intent: WriteIntent): string {
  if (intent.purpose?.trim()) return intent.purpose.trim();
  const target = intent.targetLabel ?? intent.args[1] ?? '?';
  const after = intent.after !== undefined ? ` → ${display(intent.after)}` : '';
  return `${intent.verb} ${target}${after}`;
}

/**
 * Batch summary for the correction listener.
 *
 * Same rule as `cardSummary`: the batch-wide `purpose` if present, else a
 * mechanical description of what the batch proposed.
 */
function batchSummary(intents: readonly WriteIntent[], purpose: string | undefined): string {
  if (purpose?.trim()) return purpose.trim();
  return `batch: ${intents.length} writes`;
}
