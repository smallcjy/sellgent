import { execChannel, ChannelAbortError, type ChannelResult } from './exec.js';
import { classify, unclassifiedMessage, type VerbClass } from './verbs.js';

/**
 * The channel's front door: classify, then run or refuse.
 *
 * Everything the model wants from the browser comes through here. Reads run.
 * Writes need an approval credential. Anything unclassified is refused.
 *
 * Writes are refused outright right now, because the credential does not exist
 * yet — the gate is Step 3. That ordering is deliberate: the alternative is a
 * temporary "just execute writes for now" path, and a temporary bypass is
 * indistinguishable from a permanent one once it compiles.
 */

export interface ChannelConfig {
  binaryPath: string;
  sessionName: string;
  timeoutMs: number;
  maxOutput: number;
  /** Chrome profile to reuse, so the user's own logged-in session carries over. */
  profile?: string;
  /** Show the browser window instead of running headless. */
  headed?: boolean;
}

/**
 * Proof that the gate approved this exact command.
 *
 * Step 3 defines the real thing: issued only by the gate, bound to the target's
 * identity and the page state at approval time, void after one use. It is
 * declared here as a type with no constructor so that "execute a write without
 * approval" has nothing to pass — the refusal is a compile error at every call
 * site, not a runtime check someone can forget to write.
 */
export interface ApprovalCredential {
  readonly __brand: unique symbol;
}

export type ChannelOutcome =
  | { kind: 'ran'; verbClass: VerbClass; result: ChannelResult }
  | { kind: 'refused'; reason: 'unclassified' | 'write_needs_approval'; message: string };

export class Channel {
  /** Profile set at construction time or later by the model via set-profile. */
  private sessionProfile: string | undefined;
  /** Auth state file set by the model via set-state. */
  private sessionState: string | undefined;

  constructor(private readonly config: ChannelConfig) {
    this.sessionProfile = config.profile;
  }

  get sessionName(): string {
    return this.config.sessionName;
  }

  /**
   * Run a read. Writes cannot reach this method — `classify` sends them to the
   * refusal branch, and there is no argument here that could carry approval.
   */
  async read(argv: readonly string[], signal?: AbortSignal): Promise<ChannelOutcome> {
    // Meta-commands are handled here, before browser dispatch.
    // They configure the channel session and never reach agent-browser.
    const meta = this.handleMeta(argv);
    if (meta !== null) return meta;

    const verbClass = classify(argv);

    if (verbClass === 'unclassified') {
      return {
        kind: 'refused',
        reason: 'unclassified',
        message: unclassifiedMessage(argv),
      };
    }
    if (verbClass === 'write') {
      return {
        kind: 'refused',
        reason: 'write_needs_approval',
        message:
          `"${argv[0]}" changes something, so it needs your approval before it can run. ` +
          `Approval is not wired up yet, so this was not executed.`,
      };
    }

    const result = await this.run(argv, signal ? { signal } : {});
    return { kind: 'ran', verbClass, result };
  }

  /**
   * Run an approved write.
   *
   * Reaching this method requires an `ApprovalCredential`, which only the gate
   * can produce. Nothing here re-checks whether approval was granted, because
   * the type already settled it.
   */
  async write(
    argv: readonly string[],
    _credential: ApprovalCredential,
    signal?: AbortSignal,
  ): Promise<ChannelResult> {
    return this.run(argv, signal ? { signal } : {});
  }

  /**
   * An internal read the model did not ask for: verifying an action landed,
   * reading a field back before executing against it. Kept separate from
   * `read` so audit can tell "the model looked" from "we checked".
   */
  async probe(argv: readonly string[], signal?: AbortSignal): Promise<ChannelResult> {
    if (classify(argv) !== 'read') {
      throw new Error('A probe must be a read command.');
    }
    return this.run(argv, { json: true, signal });
  }

  private run(
    argv: readonly string[],
    opts: { json?: boolean; signal?: AbortSignal } = {},
  ): Promise<ChannelResult> {
    return execChannel(argv, {
      binaryPath: this.config.binaryPath,
      sessionName: this.config.sessionName,
      timeoutMs: this.config.timeoutMs,
      maxOutput: this.config.maxOutput,
      contentBoundaries: true,
      ...(this.sessionProfile ? { profile: this.sessionProfile } : {}),
      ...(this.sessionState ? { state: this.sessionState } : {}),
      ...(this.config.headed ? { headed: true } : {}),
      ...(opts.json ? { json: true } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  }

  /**
   * Channel meta-commands: configure this session without touching the browser.
   *
   * Returns a ChannelOutcome when it handles the command, null otherwise.
   * The caller proceeds to normal dispatch only on null.
   *
   * These exist because the flags they set (--profile, --state) are global flags
   * in agent-browser's syntax — they must precede the command. The model cannot
   * splice them there directly, so meta-commands are the clean interface.
   */
  private handleMeta(argv: readonly string[]): ChannelOutcome | null {
    const verb = argv[0];

    if (verb === 'set-profile') {
      const name = argv[1]?.trim();
      if (!name) {
        return ok('set-profile requires a profile name. Example: ["set-profile", "Default"]');
      }
      this.sessionProfile = name;
      return ok(
        `Profile set to "${name}". ` +
        `The next browser open will use this Chrome profile. ` +
        `If a browser window is already open in this session, close it first.`,
      );
    }

    if (verb === 'set-state') {
      const path = argv[1]?.trim();
      if (!path) {
        return ok('set-state requires a file path. Example: ["set-state", "./auth.json"]');
      }
      this.sessionState = path;
      return ok(
        `Auth state file set to "${path}". ` +
        `The next browser open will load cookies and storage from this file.`,
      );
    }

    return null;
  }
}

export { ChannelAbortError };
export type { ChannelResult, VerbClass };

/** Build a read outcome with a plain-text message, for meta-command responses. */
function ok(text: string): ChannelOutcome {
  return {
    kind: 'ran',
    verbClass: 'read',
    result: { exitCode: 0, stdout: text, stderr: '' },
  };
}
