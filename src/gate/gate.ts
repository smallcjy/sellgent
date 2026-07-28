import type { Channel, ChannelOutcome } from '../channel/channel.js';
import type { Perception } from '../perception/perception.js';
import type { RiskLevel, Decision } from '../logging/operationLog.js';
import { createCredential } from './credential.js';
import { askConfirmation, type WriteIntent, type AskFn } from './confirmation.js';
import { judge, type Verdict } from '../kernel/judge.js';
import { readbackTarget } from './readback.js';

/**
 * The gate: intercepts write operations, shows confirmation cards, issues
 * single-use approval credentials.
 *
 * "Bypass the gate" cannot be expressed: channel.write() requires a credential,
 * and only the gate can create one.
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
}

export class Gate {
  private readonly channel: Channel;
  private readonly perception: Perception;
  private readonly ask: AskFn;
  private readonly onBeforeAsk: () => void;

  constructor(deps: GateDeps) {
    this.channel = deps.channel;
    this.perception = deps.perception;
    this.ask = deps.ask;
    this.onBeforeAsk = deps.onBeforeAsk ?? (() => {});
  }

  /**
   * Request a write operation. Shows confirmation card to the user.
   *
   * Returns the same shape as channel.read() so the kernel can treat it uniformly.
   */
  async requestWrite(
    command: readonly string[],
    signal?: AbortSignal,
  ): Promise<ChannelOutcome> {
    if (command.length === 0) {
      return {
        kind: 'refused',
        message: 'Write command cannot be empty.',
      };
    }

    const verb = command[0];

    // Probe the page to get current state. probe() is read-only, no credential needed.
    const probeResult = await this.probeForIntent(command, signal);
    if (!probeResult.ok) {
      return {
        kind: 'refused',
        message: `Could not inspect page before write: ${probeResult.reason}`,
      };
    }

    const intent: WriteIntent = {
      verb,
      args: command,
      targetLabel: probeResult.targetLabel,
      before: probeResult.before,
      after: probeResult.after,
    };

    // Stop the spinner before the card, so the question is the last thing on
    // screen rather than sitting under a "Working" line that never resolves.
    this.onBeforeAsk();

    const decision = await askConfirmation(intent, this.ask);

    if (decision !== 'approved') {
      return {
        kind: 'refused',
        reason: 'not_approved',
        message:
          'The user did not approve this change, so the page was not touched. ' +
          'Ask them what to do instead, or propose a different action.',
      };
    }

    // User approved: issue credential and execute
    const pageDigest = await this.getPageDigest(signal);
    const credential = createCredential({
      target: intent.targetLabel ?? command.join(' '),
      pageDigest,
      before: intent.before,
      after: intent.after,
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
   * Inspect the page to extract before/after values for the confirmation card.
   *
   * This is best-effort: if we can't extract structured values, we still show
   * the confirmation card with whatever we have.
   */
  private async probeForIntent(
    command: readonly string[],
    signal?: AbortSignal,
  ): Promise<
    | { ok: true; targetLabel?: string; before: unknown; after?: unknown }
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

    return {
      ok: true,
      targetLabel: this.describeTarget(command),
      before: before.attempted ? before.value : null,
      after: this.extractAfterValue(command),
    };
  }

  /**
   * Best-effort target description from the command arguments.
   */
  private describeTarget(command: readonly string[]): string | undefined {
    // agent-browser commands typically follow patterns like:
    //   fill <selector> <value>
    //   click <selector>
    //   type <selector> <text>
    //
    // The first non-flag argument after the verb is usually the selector.
    if (command.length > 1) {
      return command[1];
    }

    return undefined;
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
    try {
      const outcome = await this.channel.probe(['get', 'url'], signal);
      if (outcome.kind === 'refused') return '(unknown)';
      const url = outcome.result.stdout.trim();
      return url || '(unknown)';
    } catch {
      // The digest is audit metadata, not a safety check. Failing to read it
      // must not sink a write the user already approved.
      return '(unknown)';
    }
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
   * Determine the decision strength for a write operation.
   *
   * For now, all writes require user confirmation ('confirm').
   * Future: auto_approve for low-risk reads, double_confirm for destructive.
   */
  classifyDecision(_command: readonly string[]): Decision {
    return 'confirm';
  }
}
