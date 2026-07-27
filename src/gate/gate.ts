import type { Channel, ChannelOutcome, WriteAudit } from '../channel/channel.js';
import type { RiskLevel, Decision } from '../logging/operationLog.js';
import { createCredential, type ApprovalCredential } from './credential.js';
import { askConfirmation, type WriteIntent } from './confirmation.js';

/**
 * The gate: intercepts write operations, shows confirmation cards, issues
 * single-use approval credentials.
 *
 * "Bypass the gate" cannot be expressed: channel.write() requires a credential,
 * and only the gate can create one.
 */
export class Gate {
  constructor(private readonly channel: Channel) {}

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

    // Show confirmation card and wait for user response
    const decision = await askConfirmation(intent);

    if (decision !== 'approved') {
      const reason = decision === 'timed_out' ? 'timed out' : 'rejected by user';
      return {
        kind: 'refused',
        message: `Write ${reason}. The page was not changed.`,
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

    return this.channel.write(command, credential, signal);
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
    const verb = command[0];

    // For now, treat all writes uniformly: we don't probe for specific values.
    // The confirmation card will show the verb and args, which is enough for
    // the user to decide.
    //
    // Future: verb-specific probing (e.g., for "fill", read the current field
    // value; for "click", describe the button text).
    return {
      ok: true,
      targetLabel: this.describeTarget(command),
      before: null,
      after: this.extractAfterValue(command),
    };
  }

  /**
   * Best-effort target description from the command arguments.
   */
  private describeTarget(command: readonly string[]): string | undefined {
    const verb = command[0];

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
    // probe() with no arguments returns page metadata
    const outcome = await this.channel.probe([], signal);
    if (outcome.kind === 'refused') {
      return '(unknown)';
    }

    // Best effort: extract URL from output
    const lines = outcome.result.stdout.split('\n');
    for (const line of lines) {
      if (line.includes('URL:') || line.includes('url:')) {
        return line.trim();
      }
    }

    return '(page digest unavailable)';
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
  classifyDecision(command: readonly string[]): Decision {
    return 'confirm';
  }
}
