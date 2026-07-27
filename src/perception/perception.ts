import type { Channel, ChannelResult } from '../channel/channel.js';

/**
 * Perception: what the page actually says, in two layers.
 *
 * The old kernel handed the model `executed / blocked / unknown` and nothing
 * else. A model that cannot see the field it just typed into has to retry
 * blind, and blind retries do not converge — they accumulate. That is the root
 * of the error rate, not a shortage of tool definitions.
 *
 * So the rule here is: return what the browser said, unedited. No status codes,
 * no summarising, no re-wording. If a save button now reads "Saved", the model
 * should see the word "Saved".
 *
 * Progressive disclosure keeps that affordable:
 *   Layer 1 — structure: what regions and interactive elements exist.
 *   Layer 2 — on demand: the text of one region, one value, one condition.
 *
 * Never a full-page dump every round. A page's structure is small and stable;
 * its content is large and mostly irrelevant to the current decision.
 */

/** One observation. `text` is verbatim browser output. */
export interface Observation {
  /** The command that produced this, for the audit trail. */
  command: readonly string[];
  /** Verbatim stdout. This is what the model reads. */
  text: string;
  /** Verbatim stderr, when the browser wrote any. */
  errorText?: string;
  /** Process exit code; non-zero is a fact to reason about, not an exception. */
  exitCode: number | null;
}

export class Perception {
  constructor(private readonly channel: Channel) {}

  /**
   * Layer 1 — page structure.
   *
   * The interactive-only accessibility snapshot: roles, names, and the `@eN`
   * refs the model needs to act. Compact enough to send every round, and it
   * carries the refs, which is why it comes first rather than a text dump.
   */
  async structure(signal?: AbortSignal): Promise<Observation> {
    return this.observe(['snapshot', '-i'], signal);
  }

  /**
   * Layer 2 — read content.
   *
   * `target` narrows to one element or region when given; without it this is
   * the full accessibility tree, which is the expensive form and should be
   * asked for deliberately.
   */
  async content(target?: string, signal?: AbortSignal): Promise<Observation> {
    const argv = target ? ['get', 'text', target] : ['snapshot'];
    return this.observe(argv, signal);
  }

  /** Read one field's current value — what the gate binds a credential to. */
  async value(target: string, signal?: AbortSignal): Promise<Observation> {
    return this.observe(['get', 'value', target], signal);
  }

  /**
   * Layer 2 — wait for a condition.
   *
   * Waiting on an observable condition instead of a fixed delay is the
   * difference between "the page settled" and "some milliseconds passed".
   * A timeout is a legitimate answer here: it tells the model the condition
   * never became true, which is a different failure than never having looked.
   */
  async waitFor(
    condition: { kind: 'text' | 'selector'; value: string },
    signal?: AbortSignal,
  ): Promise<Observation> {
    return this.observe(['wait', condition.kind, condition.value], signal);
  }

  /**
   * What changed since the last snapshot in this session.
   *
   * Serves two callers: the loop, deciding whether an action landed, and the
   * gate, deciding whether the page moved between approval and execution.
   */
  async changes(signal?: AbortSignal): Promise<Observation> {
    return this.observe(['diff', 'snapshot'], signal);
  }

  private async observe(
    argv: readonly string[],
    signal?: AbortSignal,
  ): Promise<Observation> {
    const outcome = await this.channel.read(argv, signal);

    // A refusal is itself an observation. Handing it back in the same shape
    // means the model reads why it was refused and can pick another route,
    // rather than seeing an exception and retrying the same command.
    if (outcome.kind === 'refused') {
      return { command: argv, text: outcome.message, exitCode: null };
    }
    return toObservation(argv, outcome.result);
  }
}

function toObservation(
  command: readonly string[],
  result: ChannelResult,
): Observation {
  return {
    command,
    text: result.stdout,
    ...(result.stderr ? { errorText: result.stderr } : {}),
    exitCode: result.exitCode,
  };
}
