import { execChannel, ChannelAbortError, type ChannelResult } from './exec.js';
import {
  renderCapabilityProgram,
} from '../memory/capability/artifact.js';
import type {
  InstalledPageCapability,
  JsonValue,
  WindowedTextRuntime,
} from '../memory/capability/types.js';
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

interface WindowedTextTarget {
  id: string;
  row: string;
  column: string;
  slot: number;
  before: string;
  after: string;
  /** Exact model-selected cells must remain individually visible on the card. */
  exact?: boolean;
}

interface WindowedTextSkip {
  target: string;
  reason: string;
}

const WINDOWED_TEXT_PLAN = Symbol('WindowedTextPlan');

/** A preflighted capability manifest. Only this channel can create a valid value. */
export interface WindowedTextPlan {
  readonly [WINDOWED_TEXT_PLAN]: true;
  readonly capability: InstalledPageCapability;
  readonly operation: string;
  readonly runtime: WindowedTextRuntime;
  readonly binding: string;
  readonly url: string;
  readonly totalRows: number;
  readonly rowOrder: readonly string[];
  readonly targets: readonly WindowedTextTarget[];
  readonly skips: readonly WindowedTextSkip[];
  readonly intentionalSkips: readonly string[];
}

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

    // A credential-entry write carries the credential itself in `after`. It was
    // shown on the card, where the user needed to read it; it does not go to
    // disk, where nobody needs it and it would sit in a file forever.
    const redact = credential.sensitivityReason === 'credential';

    return {
      kind: 'ran',
      verbClass: 'write',
      result,
      audit: {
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
      },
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

  /** Run a fixed installed capability page program as a browser read. */
  async readCapabilityProgram(program: string, signal?: AbortSignal): Promise<ChannelOutcome> {
    const result = await this.run(['eval', program], {
      json: true,
      ...(signal ? { signal } : {}),
    });
    return { kind: 'ran', verbClass: 'read', result };
  }

  /** Build a complete, stable manifest for one artifact-declared virtual text grid. */
  async prepareWindowedTextWrite(
    capability: InstalledPageCapability,
    operation: string,
    runtime: WindowedTextRuntime,
    input: JsonValue,
    signal?: AbortSignal,
  ): Promise<{ ok: true; plan: WindowedTextPlan } | { ok: false; message: string }> {
    const firstOutcome = await this.readCapabilityProgram(
      windowedProgram(capability, runtime, 'scan'),
      signal,
    );
    const first = windowedScanFrom(firstOutcome);
    if (!first || !first.url || !first.totalRows || first.totalRows < 1) {
      return { ok: false, message: 'The editable grid must expose a stable URL and total row count before a manifest can be prepared.' };
    }
    if (first.reason === 'duplicate-row-keys') {
      return { ok: false, message: 'The editable grid does not expose unique semantic row keys. Nothing was written.' };
    }
    const request = requestedWindowedValues(input, first.columns ?? [], runtime);
    if (!request.ok) return request;
    const requested = request.values;

    const targets = new Map<string, WindowedTextTarget>();
    const skips = new Map<string, WindowedTextSkip>();
    const rows = new Set<string>();
    const collect = (window: WindowedTextWindow): string | undefined => {
      if (window.url !== first.url || window.totalRows !== first.totalRows) {
        return 'The page changed while the editable grid was being prepared. Nothing was written.';
      }
      for (const row of window.rows) rows.add(row);
      for (const skip of window.skips) {
        const prior = skips.get(skip.target);
        if (prior && prior.reason !== skip.reason) return `Ambiguous grid target ${skip.target}.`;
        skips.set(skip.target, skip);
      }
      for (const target of window.targets) {
        const prior = targets.get(target.id);
        if (prior && (prior.before !== target.before || prior.after !== target.after)) {
          return `Ambiguous grid target ${target.id}.`;
        }
        targets.set(target.id, target);
      }
      return undefined;
    };

    const movedToStart = await this.run(['eval', windowedProgram(capability, runtime, 'scroll', { __SELLGENT_FRACTION__: 0 })], {
      json: true,
      ...(signal ? { signal } : {}),
    });
    if (movedToStart.exitCode !== 0 && movedToStart.exitCode !== null) {
      return { ok: false, message: movedToStart.stderr || movedToStart.stdout || 'The virtual grid did not accept the scroll.' };
    }
    await pause(350, signal);
    const firstWindow = await this.readWindowedTextWindow(capability, runtime, requested, signal);
    if (!firstWindow.ok) return { ok: false, message: firstWindow.message };
    const firstProblem = collect(firstWindow.window);
    if (firstProblem) return { ok: false, message: firstProblem };

    const rendered = Math.max(1, firstWindow.window.rows.length);
    // Preflight does not know the complete row order yet, so it cannot seek a
    // missing row by name. Sample at half-window intervals to ensure adjacent
    // virtual windows overlap substantially; execution can then use the row
    // order collected here for exact pending-row seeks.
    const windows = Math.max(1, Math.ceil(first.totalRows / Math.max(1, Math.floor(rendered / 2))));
    for (let step = 1; step <= windows && rows.size < first.totalRows; step++) {
      const moved = await this.run(['eval', windowedProgram(capability, runtime, 'scroll', { __SELLGENT_FRACTION__: step / windows })], {
        json: true,
        ...(signal ? { signal } : {}),
      });
      if (moved.exitCode !== 0 && moved.exitCode !== null) {
        return { ok: false, message: moved.stderr || moved.stdout || 'The virtual grid did not accept the scroll.' };
      }
      await pause(350, signal);
      const next = await this.readWindowedTextWindow(capability, runtime, requested, signal);
      if (!next.ok) return next;
      const problem = collect(next.window);
      if (problem) return { ok: false, message: problem };
    }

    if (rows.size !== first.totalRows) {
      return { ok: false, message: `Only ${rows.size} of ${first.totalRows} rows could be prepared. Nothing was written.` };
    }
    const missingRows = [...new Set(requested.flatMap((target) => target.row ? [target.row] : []))]
      .filter((row) => !rows.has(row));
    if (missingRows.length > 0) {
      return { ok: false, message: `Requested grid rows were not found: ${missingRows.join(', ')}. Nothing was written.` };
    }
    const expected = requested.reduce((count, target) => count + (target.row ? 1 : first.totalRows!), 0);
    if (targets.size + skips.size !== expected) {
      return { ok: false, message: 'The grid did not provide one unambiguous result for every requested cell. Nothing was written.' };
    }

    const exactIds = request.exactIds;
    const sortedTargets = [...targets.values()]
      .map((target) => exactIds.has(target.id) ? { ...target, exact: true } : target)
      .sort((a, b) => a.id.localeCompare(b.id));
    const sortedSkips = [...skips.values()].sort((a, b) => a.target.localeCompare(b.target));
    const intentionalSkips = request.skipColumns;
    const binding = windowedManifestBinding(capability, operation, first.url, first.totalRows, sortedTargets, sortedSkips, intentionalSkips);
    return {
      ok: true,
      plan: {
        [WINDOWED_TEXT_PLAN]: true,
        capability,
        operation,
        runtime,
        binding,
        url: first.url,
        totalRows: first.totalRows,
        rowOrder: [...rows],
        targets: sortedTargets,
        skips: sortedSkips,
        intentionalSkips,
      },
    };
  }

  /** Execute a Gate-approved manifest, then independently read every target back. */
  async applyWindowedTextWrite(
    plan: WindowedTextPlan,
    credential: ApprovalCredential,
    signal?: AbortSignal,
  ): Promise<VerifiedChannelOutcome> {
    if (!isWindowedTextPlan(plan)) {
      return { kind: 'refused', message: 'Invalid composite write manifest.' };
    }
    if (!isValidCredential(credential)) {
      return { kind: 'refused', message: 'Invalid or already-used approval credential.' };
    }
    if (credential.target !== `capability-manifest:${plan.binding}` || credential.pageDigest !== plan.url) {
      return { kind: 'refused', message: 'The approval does not bind this capability manifest and page.' };
    }

    const targets = new Map(plan.targets.map((target) => [target.id, target]));
    const targetIdsByRow = new Map<string, string[]>();
    for (const target of targets.values()) {
      const ids = targetIdsByRow.get(target.row);
      if (ids) ids.push(target.id);
      else targetIdsByRow.set(target.row, [target.id]);
    }
    const rowOrder = new Set(plan.rowOrder);
    if (rowOrder.size !== plan.totalRows || [...targetIdsByRow.keys()].some((row) => !rowOrder.has(row))) {
      return { kind: 'refused', message: 'The prepared manifest does not bind every target to the complete stable row order.' };
    }
    const coverPendingRows = async (
      completed: Set<string>,
      visitWindow: () => Promise<string | undefined>,
      phase: 'write' | 'readback',
    ): Promise<string | undefined> => {
      let stalled = 0;
      for (let attempt = 0; attempt < plan.totalRows + 4 && completed.size < targets.size; attempt++) {
        const row = plan.rowOrder.find((candidate) => {
          const ids = targetIdsByRow.get(candidate);
          return ids?.some((id) => !completed.has(id)) ?? false;
        });
        if (!row) break;
        const rowIndex = plan.rowOrder.indexOf(row);
        const fraction = plan.totalRows <= 1 ? 0 : rowIndex / (plan.totalRows - 1);
        const moved = await this.run(['eval', windowedProgram(plan.capability, plan.runtime, 'seek', {
          __SELLGENT_ROW_KEY__: row,
          __SELLGENT_FRACTION__: fraction,
        })], {
          json: true,
          ...(signal ? { signal } : {}),
        });
        if (moved.exitCode !== 0 && moved.exitCode !== null) {
          return moved.stderr || moved.stdout || `The virtual grid could not seek to ${row}.`;
        }
        await pause(500, signal);
        const before = completed.size;
        const problem = await visitWindow();
        if (problem) return problem;
        stalled = completed.size === before ? stalled + 1 : 0;
        if (stalled >= 3) {
          return `The ${phase} could not reach pending row ${row} after three semantic seeks.`;
        }
      }
      return completed.size === targets.size
        ? undefined
        : `Only ${completed.size} of ${targets.size} approved text cells completed ${phase}.`;
    };
    const written = new Set<string>();
    const writeWindow = async (): Promise<string | undefined> => {
      const pending = [...targets.values()].filter((target) => !written.has(target.id));
      if (pending.length === 0) return undefined;
      const outcomes = await this.runWindowedTextPrograms(plan.capability, plan.runtime, 'write', pending, signal);
      if (!outcomes.ok) return outcomes.message;
      for (const outcome of outcomes.windows) {
        if (outcome.url !== plan.url || outcome.totalRows !== plan.totalRows) {
          return 'The grid identity changed while the approved write was running.';
        }
        for (const id of outcome.written) written.add(id);
        if (outcome.error) return outcome.error;
      }
      return undefined;
    };

    // Consume before the first browser mutation. A failure after this point can
    // require recovery, but it can never replay the approved manifest.
    consumeCredential(credential);
    const movedToStart = await this.run(['eval', windowedProgram(plan.capability, plan.runtime, 'scroll', { __SELLGENT_FRACTION__: 0 })], {
      json: true,
      ...(signal ? { signal } : {}),
    });
    if (movedToStart.exitCode !== 0 && movedToStart.exitCode !== null) {
      return { kind: 'refused', message: movedToStart.stderr || movedToStart.stdout || 'The virtual grid did not accept the scroll.' };
    }
    await pause(350, signal);
    let failure = await writeWindow();
    if (!failure && written.size < targets.size) {
      failure = await coverPendingRows(written, writeWindow, 'write');
    }

    let observed: WindowedTextWindow | undefined;
    const readBack = new Set<string>();
    if (!failure && written.size === targets.size) {
      const checkWindow = async (): Promise<string | undefined> => {
        const pending = [...targets.values()].filter((target) => !readBack.has(target.id));
        if (pending.length === 0) return undefined;
        const outcomes = await this.runWindowedTextPrograms(plan.capability, plan.runtime, 'read', pending, signal);
        if (!outcomes.ok) return outcomes.message;
        for (const next of outcomes.windows) {
          observed = next;
          if (observed.url !== plan.url || observed.totalRows !== plan.totalRows) {
            return 'The grid identity changed before readback completed.';
          }
          for (const target of observed.targets) {
            const expected = targets.get(target.id);
            if (!expected || !windowedTextValuesEqual(target.before, expected.after)) {
              return `Readback did not match the approved value for ${target.id}: expected ${expected?.after ?? '(missing)'}, observed ${target.before}.`;
            }
            readBack.add(target.id);
          }
          if (observed.error) return observed.error;
        }
        return undefined;
      };
      const movedToReadStart = await this.run(['eval', windowedProgram(plan.capability, plan.runtime, 'scroll', { __SELLGENT_FRACTION__: 0 })], {
        json: true,
        ...(signal ? { signal } : {}),
      });
      if (movedToReadStart.exitCode !== 0 && movedToReadStart.exitCode !== null) {
        failure = movedToReadStart.stderr || movedToReadStart.stdout || 'The virtual grid did not accept the scroll.';
      } else {
        await pause(350, signal);
        failure = await checkWindow();
      }
      if (!failure && readBack.size < targets.size) {
        failure = await coverPendingRows(readBack, checkWindow, 'readback');
      }
    }

    const complete = !failure && written.size === targets.size && readBack.size === targets.size;
    const summary = {
      ok: complete,
      totalRows: plan.totalRows,
      approvedTextCells: targets.size,
      written: written.size,
      verified: readBack.size,
      skippedColumns: plan.intentionalSkips,
      skipped: plan.skips,
      ...(failure ? { error: failure } : {}),
    };
    return {
      kind: 'ran',
      verbClass: 'write',
      result: { exitCode: complete ? 0 : 1, stdout: JSON.stringify(summary), stderr: '' },
      audit: windowedTextAudit(credential),
      verdict: complete
        ? { ok: true, observed: `${readBack.size} approved text cells read back across ${plan.totalRows} rows.` }
        : { ok: false, failure: written.size > 0 ? 'intent' : 'execution', observed: failure || 'The complete capability manifest was not verified.', nextStep: 'Stop. Inspect the grid before any further write.' },
    };
  }

  private async readWindowedTextWindow(
    capability: InstalledPageCapability,
    runtime: WindowedTextRuntime,
    requested: readonly WindowedTextRequestedValue[],
    signal?: AbortSignal,
  ): Promise<{ ok: true; window: WindowedTextWindow } | { ok: false; message: string }> {
    const outcomes = await this.runWindowedTextPrograms(capability, runtime, 'read', requested, signal);
    if (!outcomes.ok) return outcomes;
    try {
      return { ok: true, window: mergeWindowedTextWindows(outcomes.windows) };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : 'The grid changed while being read.' };
    }
  }

  /**
   * Keep the page program below the operating system's argv limit.
   *
   * Grid targets are data embedded in the closed program, not separate CLI
   * arguments. A large exact-cell request can therefore make one `eval`
   * argument too large for spawn. Batching changes only transport: every
   * target still comes from the approved manifest and is read back separately.
   */
  private async runWindowedTextPrograms(
    capability: InstalledPageCapability,
    runtime: WindowedTextRuntime,
    mode: 'read' | 'write',
    targets: readonly (WindowedTextRequestedValue | WindowedTextTarget)[],
    signal?: AbortSignal,
  ): Promise<{ ok: true; windows: WindowedTextWindow[] } | { ok: false; message: string }> {
    const windows: WindowedTextWindow[] = [];
    let chunks: (WindowedTextRequestedValue | WindowedTextTarget)[][];
    try {
      chunks = windowedTextProgramChunks(capability, runtime, mode, targets);
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : 'The grid request was too large to send safely.' };
    }
    for (const chunk of chunks) {
      const result = await this.run(['eval', windowedProgram(capability, runtime, 'text', {
        __SELLGENT_PAYLOAD__: { mode, targets: chunk },
      })], {
        json: true,
        ...(signal ? { signal } : {}),
      });
      const window = windowedTextWindowFrom(result.stdout);
      const action = mode === 'write' ? 'write' : 'read';
      if (result.exitCode !== 0 && result.exitCode !== null) {
        return { ok: false, message: result.stderr || result.stdout || `The grid ${action} did not run.` };
      }
      if (!window?.ok) {
        return { ok: false, message: window?.error || window?.message || `The grid ${action} failed.` };
      }
      windows.push(window);
    }
    return { ok: true, windows };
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



interface WindowedRow {
  key: string;
  label: string;
}

interface WindowedColumn {
  key: string;
  label: string;
}

interface WindowedScan {
  ok: boolean;
  reason?: string;
  url?: string;
  totalRows?: number | null;
  virtual?: boolean;
  columns?: WindowedColumn[];
  renderedRows?: WindowedRow[];
}

/** Pull an artifact scan program's JSON out of agent-browser's JSON envelope. */
function windowedScanFrom(outcome: ChannelOutcome): WindowedScan | undefined {
  if (outcome.kind !== 'ran') return undefined;
  return findWindowedScan(outcome.result.stdout);
}

function findWindowedScan(value: unknown): WindowedScan | undefined {
  if (typeof value === 'string') {
    try {
      return findWindowedScan(JSON.parse(value));
    } catch {
      const start = value.indexOf('{');
      return start === -1 ? undefined : findWindowedScan(value.slice(start));
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  const scanShape = 'renderedRows' in candidate || 'totalRows' in candidate;
  if (typeof candidate.ok === 'boolean' && scanShape) {
    const rows = candidate.renderedRows;
    if (
      rows === undefined ||
      (Array.isArray(rows) && rows.every((row) => {
        if (!row || typeof row !== 'object') return false;
        const entry = row as Record<string, unknown>;
        return typeof entry.key === 'string' && typeof entry.label === 'string';
      }))
    ) {
      return {
        ok: candidate.ok,
        ...(typeof candidate.reason === 'string' ? { reason: candidate.reason } : {}),
        ...(typeof candidate.url === 'string' ? { url: candidate.url } : {}),
        ...(typeof candidate.totalRows === 'number' || candidate.totalRows === null
          ? { totalRows: candidate.totalRows as number | null }
          : {}),
        ...(typeof candidate.virtual === 'boolean' ? { virtual: candidate.virtual } : {}),
        ...(Array.isArray(candidate.columns) && candidate.columns.every((column) => {
          if (!column || typeof column !== 'object') return false;
          const entry = column as Record<string, unknown>;
          return typeof entry.key === 'string' && typeof entry.label === 'string';
        }) ? { columns: candidate.columns as WindowedColumn[] } : {}),
        ...(Array.isArray(rows) ? { renderedRows: rows as WindowedRow[] } : {}),
      };
    }
  }
  for (const key of ['data', 'result', 'value']) {
    const nested = findWindowedScan(candidate[key]);
    if (nested) return nested;
  }
  return undefined;
}

interface WindowedTextRequestedValue {
  row?: string;
  column: string;
  slot: number;
  after: string;
}

interface WindowedTextWindow {
  ok: boolean;
  url?: string;
  totalRows?: number | null;
  rows: string[];
  targets: WindowedTextTarget[];
  skips: WindowedTextSkip[];
  written: string[];
  error?: string;
  message?: string;
}

function requestedWindowedValues(
  input: JsonValue,
  columns: readonly WindowedColumn[],
  runtime: WindowedTextRuntime,
): {
  ok: true;
  values: WindowedTextRequestedValue[];
  exactIds: ReadonlySet<string>;
  skipColumns: readonly string[];
} | { ok: false; message: string } {
  if (!isJsonObject(input)) return { ok: false, message: 'Capability input must be an object.' };
  const values: WindowedTextRequestedValue[] = [];
  const uniform = new Set<string>();
  const requestedUniform = input.values;
  if (requestedUniform !== undefined && !isJsonObject(requestedUniform)) {
    return { ok: false, message: 'Capability input.values must be an object.' };
  }
  for (const [name, specification] of Object.entries(runtime.uniform)) {
    const value = requestedUniform?.[name];
    if (value === undefined) continue;
    if (specification.slots === 1) {
      if (typeof value !== 'string') return { ok: false, message: `Capability input.values.${name} must be text.` };
      uniform.add(`${specification.column}\u00010`);
      values.push({ column: specification.column, slot: 0, after: value });
      continue;
    }
    if (!Array.isArray(value) || value.length === 0 || value.length > specification.slots || value.some((item) => typeof item !== 'string')) {
      return { ok: false, message: `Capability input.values.${name} must contain one to ${specification.slots} text values.` };
    }
    for (const [slot, item] of value.entries()) {
      uniform.add(`${specification.column}\u0001${slot}`);
      values.push({ column: specification.column, slot, after: item as string });
    }
  }
  const knownColumns = new Set(columns.map((column) => column.key));
  const exact = new Set<string>();
  const cells = input.cells;
  if (cells !== undefined && !Array.isArray(cells)) {
    return { ok: false, message: 'Capability input.cells must be an array.' };
  }
  for (const rawCell of cells ?? []) {
    if (!isJsonObject(rawCell)) return { ok: false, message: 'Every exact cell must be an object.' };
    const rowKey = rawCell.rowKey;
    const columnKey = rawCell.columnKey;
    const rawSlot = rawCell.slot ?? 0;
    const value = rawCell.value;
    if (typeof rowKey !== 'string' || !rowKey.trim() || typeof columnKey !== 'string' || !columnKey.trim()
      || typeof rawSlot !== 'number' || !Number.isInteger(rawSlot) || rawSlot < 0 || typeof value !== 'string') {
      return { ok: false, message: 'Every exact grid cell needs a non-empty rowKey and columnKey, text value, and non-negative integer slot.' };
    }
    if (!knownColumns.has(columnKey)) {
      return { ok: false, message: `Requested grid column was not detected: ${columnKey}. Nothing was written.` };
    }
    const slot = rawSlot;
    const field = `${columnKey}\u0001${slot}`;
    if (uniform.has(field)) {
      return { ok: false, message: `Exact grid cell overlaps a uniform value: ${rowKey} / ${columnKey}[${slot + 1}].` };
    }
    const id = `${rowKey}\u0001${field}`;
    if (exact.has(id)) {
      return { ok: false, message: `Exact grid cell was requested more than once: ${rowKey} / ${columnKey}[${slot + 1}].` };
    }
    exact.add(id);
    values.push({ row: rowKey, column: columnKey, slot, after: value });
  }
  const matrix = input.matrix;
  if (matrix !== undefined) {
    if (!isJsonObject(matrix) || !Array.isArray(matrix.columnKeys) || !Array.isArray(matrix.rows)) {
      return { ok: false, message: 'Capability input.matrix needs columnKeys and rows arrays.' };
    }
    const columnKeys = matrix.columnKeys;
    if (columnKeys.length === 0 || columnKeys.some((key) => typeof key !== 'string' || !key.trim())) {
      return { ok: false, message: 'Every matrix columnKey must be non-empty text.' };
    }
    if (new Set(columnKeys).size !== columnKeys.length) return { ok: false, message: 'Matrix columnKeys must not repeat.' };
    for (const columnKey of columnKeys as string[]) {
      if (!knownColumns.has(columnKey)) return { ok: false, message: `Requested grid column was not detected: ${columnKey}. Nothing was written.` };
    }
    for (const rawRow of matrix.rows) {
      if (!isJsonObject(rawRow) || typeof rawRow.rowKey !== 'string' || !rawRow.rowKey.trim() || !Array.isArray(rawRow.values)
        || rawRow.values.length !== columnKeys.length || rawRow.values.some((value) => typeof value !== 'string')) {
        return { ok: false, message: 'Every matrix row needs one non-empty rowKey and one text value per column.' };
      }
      for (let index = 0; index < columnKeys.length; index++) {
        const column = columnKeys[index] as string;
        const field = `${column}\u00010`;
        if (uniform.has(field)) return { ok: false, message: `Matrix cell overlaps a uniform value: ${rawRow.rowKey} / ${column}[1].` };
        const id = `${rawRow.rowKey}\u0001${field}`;
        if (exact.has(id)) return { ok: false, message: `Exact grid cell was requested more than once: ${rawRow.rowKey} / ${column}[1].` };
        exact.add(id);
        values.push({ row: rawRow.rowKey, column, slot: 0, after: rawRow.values[index] as string });
      }
    }
  }
  const requestedSkips = input.skipColumns;
  if (requestedSkips !== undefined && (!Array.isArray(requestedSkips) || requestedSkips.some((column) => typeof column !== 'string' || !column.trim()))) {
    return { ok: false, message: 'Capability input.skipColumns must be an array of non-empty column keys.' };
  }
  return values.length > 0
    ? { ok: true, values, exactIds: exact, skipColumns: [...new Set((requestedSkips ?? []) as string[])].sort() }
    : { ok: false, message: 'Choose at least one artifact-declared uniform value, exact grid cell, or matrix cell.' };
}

function windowedManifestBinding(
  capability: InstalledPageCapability,
  operation: string,
  url: string,
  totalRows: number,
  targets: readonly WindowedTextTarget[],
  skips: readonly WindowedTextSkip[],
  intentionalSkips: readonly string[],
): string {
  // This is an identity binding, not a secrecy boundary. JSON is used instead
  // of an ad-hoc joined string so row labels cannot make two manifests collide.
  return JSON.stringify({
    capability: { id: capability.id, version: capability.version, operation },
    url,
    totalRows,
    targets,
    skips,
    intentionalSkips: [...intentionalSkips].sort(),
  });
}

function isWindowedTextPlan(value: unknown): value is WindowedTextPlan {
  return typeof value === 'object' && value !== null && WINDOWED_TEXT_PLAN in value;
}

function windowedTextAudit(credential: ApprovalCredential): WriteAudit {
  return {
    credentialId: credential.id,
    columnVerified: credential.columnVerified,
    before: credential.before,
    after: credential.after,
    approvalMode: credential.approvalMode,
    permissionLevel: credential.permissionLevel,
    sensitivity: credential.sensitivity,
    ...(credential.sensitivityReason ? { sensitivityReason: credential.sensitivityReason } : {}),
  };
}

function windowedTextValuesEqual(observed: string, approved: string): boolean {
  if (observed === approved) return true;
  const left = observed.trim();
  const right = approved.trim();
  if (left === '' || right === '') return false;
  const leftNumber = Number(left);
  const rightNumber = Number(right);
  return Number.isFinite(leftNumber) && Number.isFinite(rightNumber) && leftNumber === rightNumber;
}

function windowedTextWindowFrom(value: unknown): WindowedTextWindow | undefined {
  const found = findWindowedTextWindow(value);
  if (!found) return undefined;
  const rows = Array.isArray(found.rows) && found.rows.every((row) => typeof row === 'string') ? found.rows : [];
  const targets = Array.isArray(found.targets) ? found.targets.filter(isWindowedTextTarget) : [];
  const skips = Array.isArray(found.skips) ? found.skips.filter(isWindowedTextSkip) : [];
  const written = Array.isArray(found.written) && found.written.every((id) => typeof id === 'string') ? found.written : [];
  return {
    ok: found.ok === true,
    ...(typeof found.url === 'string' ? { url: found.url } : {}),
    ...(typeof found.totalRows === 'number' || found.totalRows === null ? { totalRows: found.totalRows } : {}),
    rows,
    targets,
    skips,
    written,
    ...(typeof found.error === 'string' ? { error: found.error } : {}),
    ...(typeof found.message === 'string' ? { message: found.message } : {}),
  };
}

function findWindowedTextWindow(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    try {
      return findWindowedTextWindow(JSON.parse(value));
    } catch {
      const start = value.indexOf('{');
      return start === -1 ? undefined : findWindowedTextWindow(value.slice(start));
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.ok === 'boolean' && ('targets' in candidate || 'message' in candidate)) return candidate;
  for (const key of ['data', 'result', 'value']) {
    const nested = findWindowedTextWindow(candidate[key]);
    if (nested) return nested;
  }
  return undefined;
}

function isWindowedTextTarget(value: unknown): value is WindowedTextTarget {
  if (!value || typeof value !== 'object') return false;
  const target = value as Record<string, unknown>;
  return typeof target.id === 'string' && typeof target.row === 'string'
    && typeof target.column === 'string' && typeof target.slot === 'number'
    && typeof target.before === 'string' && typeof target.after === 'string';
}

function isWindowedTextSkip(value: unknown): value is WindowedTextSkip {
  return !!value && typeof value === 'object'
    && typeof (value as Record<string, unknown>).target === 'string'
    && typeof (value as Record<string, unknown>).reason === 'string';
}

// Windows imposes a 32 KiB command-line limit and other platforms have their
// own argv budgets. Leave room for the browser binary's global flags and the
// environment rather than depending on the current machine's larger limit.
const MAX_WINDOWED_TEXT_EVAL_BYTES = 24 * 1024;

function windowedTextProgramChunks<T extends WindowedTextRequestedValue | WindowedTextTarget>(
  capability: InstalledPageCapability,
  runtime: WindowedTextRuntime,
  mode: 'read' | 'write',
  targets: readonly T[],
): T[][] {
  const chunks: T[][] = [];
  let chunk: T[] = [];
  for (const target of targets) {
    const candidate = [...chunk, target];
    if (chunk.length > 0 && windowedTextProgramSize(capability, runtime, mode, candidate) > MAX_WINDOWED_TEXT_EVAL_BYTES) {
      chunks.push(chunk);
      chunk = [target];
    } else {
      chunk = candidate;
    }
    if (windowedTextProgramSize(capability, runtime, mode, chunk) > MAX_WINDOWED_TEXT_EVAL_BYTES) {
      throw new Error('One grid cell is too large to send safely to the browser. Shorten its row label or value and try again.');
    }
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

function windowedTextProgramSize(
  capability: InstalledPageCapability,
  runtime: WindowedTextRuntime,
  mode: 'read' | 'write',
  targets: readonly (WindowedTextRequestedValue | WindowedTextTarget)[],
): number {
  return Buffer.byteLength(windowedProgram(capability, runtime, 'text', {
    __SELLGENT_PAYLOAD__: { mode, targets },
  }), 'utf8');
}

function mergeWindowedTextWindows(windows: readonly WindowedTextWindow[]): WindowedTextWindow {
  const first = windows[0];
  if (!first) throw new Error('A grid read produced no windows.');
  const rows = new Set<string>();
  const targets = new Map<string, WindowedTextTarget>();
  const skips = new Map<string, WindowedTextSkip>();
  const written = new Set<string>();
  for (const window of windows) {
    if (window.url !== first.url || window.totalRows !== first.totalRows) {
      throw new Error('The grid identity changed while a virtual window was being read.');
    }
    for (const row of window.rows) rows.add(row);
    for (const target of window.targets) targets.set(target.id, target);
    for (const skip of window.skips) skips.set(skip.target, skip);
    for (const id of window.written) written.add(id);
  }
  return {
    ...first,
    rows: [...rows],
    targets: [...targets.values()],
    skips: [...skips.values()],
    written: [...written],
  };
}







function windowedProgram(
  capability: InstalledPageCapability,
  runtime: WindowedTextRuntime,
  role: 'scan' | 'scroll' | 'seek' | 'text',
  values: Readonly<Record<string, unknown>> = {},
): string {
  return renderCapabilityProgram(capability, runtime[role], values);
}

function isJsonObject(value: JsonValue): value is { readonly [key: string]: JsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ChannelAbortError());
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new ChannelAbortError());
    }, { once: true });
  });
}
