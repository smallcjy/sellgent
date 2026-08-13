import { execChannel, ChannelAbortError, type ChannelResult } from './exec.js';
import { classify, unclassifiedMessage, type VerbClass } from './verbs.js';
import {
  type ApprovalCredential,
  type ApprovalMode,
  isValidCredential,
  consumeCredential,
} from '../gate/credential.js';
import type {
  SensitivityReason,
  WriteSensitivity,
} from '../gate/sensitivity.js';
import type { PermissionLevel } from '../../runtime/config/config.js';

/**
 * The channel's front door: classify, then run or refuse.
 *
 * Everything the model wants from the browser comes through here. Reads run.
 * Writes require a single-use ApprovalCredential issued by the gate. Anything
 * unclassified is refused.
 *
 * The credential type has no public constructor — "execute a write without
 * approval" is a compile error at every call site, not a runtime check.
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
  /** Launch flags for Chrome itself. See STEALTH_ARGS. */
  chromeArgs?: readonly string[];
}

/**
 * Chrome launch flags applied to every session.
 *
 * Without this, Chrome reports `navigator.webdriver === true` and login-gated
 * sites restrict or refuse sign-in. That one property is the whole problem:
 * agent-browser does not pass `--enable-automation`, so the infobar and the
 * detections keyed on it are already absent, and the user agent it reports is
 * the same one a hand-opened Chrome reports.
 *
 * Assembled by the runtime like every other global flag — the model does not
 * contribute launch arguments. Extend via BROWSER_CHROME_ARGS rather than here.
 */
export const STEALTH_ARGS = [
  '--disable-blink-features=AutomationControlled',
] as const;

/**
 * Audit metadata attached to an approved write outcome, used by the kernel for
 * logging.
 *
 * Copied off the credential rather than re-derived by the caller: the credential
 * is what the gate actually issued, so it is the only account of the approval
 * that cannot disagree with what happened. A kernel that re-classified the
 * command to fill this in would be a second decision point, and two of them
 * drift — the same reason classification does not live in the loop.
 */
export interface WriteAudit {
  credentialId: string;
  /**
   * Whether the target's table column was part of the credential's binding.
   *
   * False means there was no column to bind — most pages are not tables — not
   * that a check was skipped. It is recorded because with it the audit trail
   * can say which writes carried the stronger binding and which fell back to
   * role and name alone; without it that distinction is unrecoverable.
   */
  columnVerified: boolean;
  before: unknown;
  after: unknown;
  /** 'human' when the user answered a card; 'auto' when the level let it pass. */
  approvalMode: ApprovalMode;
  /** The permission level in force when this ran. */
  permissionLevel: PermissionLevel;
  /** Ordinary or sensitive, as the gate classified it before asking. */
  sensitivity: WriteSensitivity;
  /** Why it was sensitive. Absent when ordinary. */
  sensitivityReason?: SensitivityReason;
}

/**
 * What replaces a credential value on its way to disk.
 *
 * The card shows the real value — INVARIANTS #8: a user cannot approve
 * `<REDACTED>`. The audit log does not — INVARIANTS #14: no credential, token,
 * or password in plaintext on disk. Both hold because the card reads the intent
 * in memory and the log reads this.
 */
const REDACTED = '<redacted: credential value>';

export type FailureClass = 'perception' | 'location' | 'execution' | 'intent';

export type Verdict =
  | { ok: true; observed: string }
  | { ok: false; failure: FailureClass; observed: string; nextStep: string };

type RanChannelOutcome = {
  kind: 'ran';
  verbClass: VerbClass;
  result: ChannelResult;
  audit?: WriteAudit;
};

type RefusedChannelOutcome = { kind: 'refused'; reason?: string; message: string };

export type ChannelOutcome = RanChannelOutcome | RefusedChannelOutcome;

/** A write result whose effect was checked against the page afterward. */
export type VerifiedChannelOutcome =
  | (RanChannelOutcome & { verdict: Verdict })
  | RefusedChannelOutcome;

export type FixedProgramRunner = (
  program: string,
  signal?: AbortSignal,
) => Promise<ChannelResult>;

export type ApprovedFixedProgramResult<T> =
  | { ok: true; value: T; audit: WriteAudit }
  | { ok: false; reason: 'invalid_credential' | 'binding_mismatch' };

export class Channel {
  /** Profile set at construction time or later by the model via set-profile. */
  private sessionProfile: string | undefined;
  /** Auth state file set by the model via set-state. */
  private sessionState: string | undefined;
  /**
   * Whether any command has reached the browser.
   *
   * Read by `close`: a session that never dispatched has no daemon to shut
   * down, and spawning the binary to tell it so costs ~900ms on the way out of
   * a conversation that never opened a page.
   */
  private dispatched = false;

  constructor(private readonly config: ChannelConfig) {
    this.sessionProfile = config.profile;
  }

  get sessionName(): string {
    return this.config.sessionName;
  }

  /** Update the profile used by subsequent browser commands. */
  setProfile(profile: string | undefined): void {
    this.sessionProfile = profile;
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
          `"${argv[0]}" changes something on the page. ` +
          `Send this command to the gate for user approval.`,
      };
    }

    const result = await this.run(argv, signal ? { signal } : {});
    return { kind: 'ran', verbClass, result };
  }

  /**
   * Run an approved write.
   *
   * Reaching this method requires an `ApprovalCredential`, which only the gate
   * can produce. The credential is validated and consumed (marked as used) to
   * prevent replay.
   */
  async write(
    argv: readonly string[],
    credential: ApprovalCredential,
    signal?: AbortSignal,
  ): Promise<ChannelOutcome> {
    if (!isValidCredential(credential)) {
      return {
        kind: 'refused',
        message: 'Invalid or already-used approval credential.',
      };
    }

    consumeCredential(credential);
    const result = await this.run(argv, signal ? { signal } : {});

    return {
      kind: 'ran',
      verbClass: 'write',
      result,
      audit: writeAudit(credential),
    };
  }

  /**
   * An internal read the model did not ask for: verifying an action landed,
   * reading a field back before executing against it. Kept separate from
   * `read` so audit can tell "the model looked" from "we checked".
   */
  async probe(argv: readonly string[], signal?: AbortSignal): Promise<ChannelOutcome> {
    if (classify(argv) !== 'read') {
      return {
        kind: 'refused',
        message: 'A probe must be a read command.',
      };
    }
    const result = await this.run(argv, { json: true, signal });
    return { kind: 'ran', verbClass: 'read', result };
  }

  /** Execute a trusted installed page program for a deterministic read or probe. */
  async runFixedProgram(program: string, signal?: AbortSignal): Promise<ChannelResult> {
    return this.run(['eval', program], {
      json: true,
      ...(signal ? { signal } : {}),
    });
  }

  /**
   * Open a short-lived fixed-program executor using one bound credential.
   *
   * The credential is consumed before the callback can mutate the page. The
   * executor cannot be retained and reused after the callback returns.
   */
  async withApprovedFixedProgramExecution<T>(
    credential: ApprovalCredential,
    binding: { target: string; pageDigest: string },
    task: (run: FixedProgramRunner) => Promise<T>,
  ): Promise<ApprovedFixedProgramResult<T>> {
    if (!isValidCredential(credential)) {
      return { ok: false, reason: 'invalid_credential' };
    }
    if (
      credential.target !== binding.target
      || credential.pageDigest !== binding.pageDigest
    ) {
      return { ok: false, reason: 'binding_mismatch' };
    }

    consumeCredential(credential);
    let active = true;
    const run: FixedProgramRunner = async (program, signal) => {
      if (!active) throw new Error('Approved fixed-program executor has expired.');
      return this.run(['eval', program], {
        json: true,
        ...(signal ? { signal } : {}),
      });
    };

    try {
      return {
        ok: true,
        value: await task(run),
        audit: writeAudit(credential),
      };
    } finally {
      active = false;
    }
  }

  /**
   * Close the browser session owned by this channel.
   *
   * Not routed through the gate: this is system-level cleanup, not a
   * user-account write. Called at shutdown to terminate the agent-browser
   * daemon and its Chrome instance. Errors are suppressed — if the session
   * is already gone, there is nothing to clean up.
   */
  async close(): Promise<void> {
    if (!this.dispatched) return; // Nothing ever opened; nothing to close.
    try {
      await execChannel(['close'], {
        binaryPath: this.config.binaryPath,
        sessionName: this.config.sessionName,
        timeoutMs: 5_000,
      });
    } catch {
      // Session may already be gone. Not an error.
    }
  }

  private async run(
    argv: readonly string[],
    opts: { json?: boolean; signal?: AbortSignal } = {},
  ): Promise<ChannelResult> {
    this.dispatched = true;
    const result = await execChannel(argv, {
      binaryPath: this.config.binaryPath,
      sessionName: this.config.sessionName,
      timeoutMs: this.config.timeoutMs,
      maxOutput: this.config.maxOutput,
      contentBoundaries: true,
      ...(this.sessionProfile ? { profile: this.sessionProfile } : {}),
      ...(this.sessionState ? { state: this.sessionState } : {}),
      ...(this.config.headed ? { headed: true } : {}),
      ...(this.config.chromeArgs?.length ? { chromeArgs: this.config.chromeArgs } : {}),
      ...(opts.json ? { json: true } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });

    // Chrome's singleton lock causes a specific failure: when Chrome detects
    // another process already owns the profile, it hands off the command and exits
    // cleanly with code 0 before ever writing DevToolsActivePort. This happens
    // during the window when a previous Chrome is shutting down but hasn't fully
    // released the lock yet.
    //
    // Retrying immediately hits the same lock. Wait for the lock to clear, then
    // retry once. This consumes the transient race condition here rather than
    // surfacing it to the model, which would retry instantly and fail again.
    if (
      result.exitCode === 1 &&
      result.stderr.includes('Chrome exited early') &&
      result.stderr.includes('exit code: 0') &&
      result.stderr.includes('DevToolsActivePort')
    ) {
      // Wait for the lock to clear. The profile directory's SingletonLock symlink
      // disappears when the owning Chrome exits. Poll it with a bounded timeout.
      const lockCleared = await this.waitForProfileLock(10_000, opts.signal);
      if (!lockCleared) {
        // Timeout expired, lock still held. Return the original error — the lock
        // is genuinely held by another process, not a transient shutdown race.
        return result;
      }

      // Lock cleared. Retry once.
      return execChannel(argv, {
        binaryPath: this.config.binaryPath,
        sessionName: this.config.sessionName,
        timeoutMs: this.config.timeoutMs,
        maxOutput: this.config.maxOutput,
        contentBoundaries: true,
        ...(this.sessionProfile ? { profile: this.sessionProfile } : {}),
        ...(this.sessionState ? { state: this.sessionState } : {}),
        ...(this.config.headed ? { headed: true } : {}),
        ...(this.config.chromeArgs?.length ? { chromeArgs: this.config.chromeArgs } : {}),
        ...(opts.json ? { json: true } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    }

    return result;
  }

  /**
   * Wait for Chrome's SingletonLock to be released.
   *
   * Returns true when the lock file disappears (or was never present), false if
   * the timeout expires while the lock is still held. Polls every 500ms.
   */
  private async waitForProfileLock(
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!this.sessionProfile) {
      // No profile configured — can't check the lock. Assume it's clear.
      return true;
    }

    const { existsSync } = await import('node:fs');
    const { join } = await import('node:path');
    const lockPath = join(this.sessionProfile, 'SingletonLock');

    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (signal?.aborted) return false;
      if (!existsSync(lockPath)) return true;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return false;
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

function writeAudit(credential: ApprovalCredential): WriteAudit {
  const redact = credential.sensitivityReason === 'credential';
  return {
    credentialId: credential.id,
    columnVerified: credential.columnVerified,
    before: redact ? REDACTED : credential.before,
    after: redact ? REDACTED : credential.after,
    approvalMode: credential.approvalMode,
    permissionLevel: credential.permissionLevel,
    sensitivity: credential.sensitivity,
    ...(credential.sensitivityReason
      ? { sensitivityReason: credential.sensitivityReason }
      : {}),
  };
}
