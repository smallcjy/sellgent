import type { Channel, ChannelOutcome } from '../channel/channel.js';
import { classify } from '../channel/verbs.js';
import { parseRefMap, type Perception } from '../perception/perception.js';
import type { RiskLevel } from '../logging/operationLog.js';
import type { PermissionLevel } from '../config/config.js';
import { createCredential, type ApprovalMode } from './credential.js';
import {
  askConfirmation,
  askBatchConfirmation,
  type WriteIntent,
  type AskFn,
  type ConfirmStrength,
} from './confirmation.js';
import { judge, type Verdict } from '../kernel/judge.js';
import { readbackTarget } from './readback.js';
import { classifySensitivity } from './sensitivity.js';
import { validateElementType, findNearbyTextboxes } from './elementTypeValidation.js';
import { RefWitness, checkRefFreshness } from './refFreshness.js';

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

export class Gate {
  private readonly channel: Channel;
  private readonly perception: Perception;
  private readonly ask: AskFn;
  private readonly onBeforeAsk: () => void;
  private readonly onAutoApproved: (summary: string) => void;
  private readonly onCorrection: (correction: string, proposed: string) => void;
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
  ): Promise<ChannelOutcome[]> {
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
    const outcomes: ChannelOutcome[] = [];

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
  ): Promise<ChannelOutcome> {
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

    const outcome = await this.channel.write(command, credential, signal);

    // Look at the page before reporting. A write that exits 0 has only told us
    // the command was accepted, which is not the same as the value having
    // changed — a readonly field answers "✓ Done" and stays as it was, or
    // blanks itself. The user approved a specific change; whether that change
    // is what the page now holds is a question only the page can answer.
    if (outcome.kind === 'refused') return outcome;

    const readback = await readbackTarget(this.perception, command, signal);
    const verdict = judge(
      command,
      outcome.result,
      { target: intent.targetLabel, before: intent.before, after: intent.after },
      readback,
    );

    return { ...outcome, verdict };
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
    | { ok: true; intent: WriteIntent }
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

