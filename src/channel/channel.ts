import { execChannel, ChannelAbortError, type ChannelResult } from './exec.js';
import {
  INSTALLED_PAGE_CAPABILITIES,
  renderCapabilityProgram,
} from '../perception/capabilities.js';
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
import type { PermissionLevel } from '../config/config.js';
import type { Verdict } from '../kernel/judge.js';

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

export type ChannelOutcome =
  | {
      kind: 'ran';
      verbClass: VerbClass;
      result: ChannelResult;
      audit?: WriteAudit;
      /**
       * How the page looked afterward. Present when something checked — the
       * gate judges every write it executes. Absent on plain reads, where the
       * output the model asked for is itself the observation.
       */
      verdict?: Verdict;
    }
  | { kind: 'refused'; reason?: string; message: string };

/** One semantic text cell chosen from keys returned by the table scanner. */
export interface TableTextCellSpec {
  rowKey: string;
  columnKey: string;
  slot: number;
  value: string;
}

/** Values the model may request in one virtual table. */
export interface TableTextFillSpec {
  /** Optional uniform values for the supported base-SKU columns. */
  values?: Partial<{
    retail: string;
    declared: string;
    stock: string;
    weight: string;
    package: string[];
  }>;
  /** Exact row/column/value bindings, including regional-price cells. */
  cells: readonly TableTextCellSpec[];
  /** Columns the user deliberately asked this first text-only path to leave alone. */
  skipColumns: readonly string[];
}

interface TableTextTarget {
  id: string;
  row: string;
  column: string;
  slot: number;
  before: string;
  after: string;
  /** Exact model-selected cells must remain individually visible on the card. */
  exact?: boolean;
}

interface TableTextSkip {
  target: string;
  reason: string;
}

const TABLE_TEXT_PLAN = Symbol('TableTextPlan');

const LEGACY_TABLE_CAPABILITY = INSTALLED_PAGE_CAPABILITIES.find(
  (capability) => capability.id === 'aliexpress-sku-table',
);

if (!LEGACY_TABLE_CAPABILITY) {
  throw new Error('Installed legacy table capability is missing.');
}

function legacyTableProgram(path: string, values: Readonly<Record<string, unknown>> = {}): string {
  if (!LEGACY_TABLE_CAPABILITY) throw new Error('Installed legacy table capability is missing.');
  return renderCapabilityProgram(LEGACY_TABLE_CAPABILITY, path, values);
}

/** A preflighted table manifest. Only this channel can create a valid value. */
export interface TableTextPlan {
  readonly [TABLE_TEXT_PLAN]: true;
  readonly binding: string;
  readonly url: string;
  readonly totalRows: number;
  readonly rowOrder: readonly string[];
  readonly targets: readonly TableTextTarget[];
  readonly skips: readonly TableTextSkip[];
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

  /**
   * Inspect the current page's large editable table.
   *
   * `eval` is deliberately not a model-visible browser verb. This method is the
   * only caller, and its source is the capability's fixed read-only program:
   * it has no input, does not scroll, and never mutates the document.
   * Keeping the page-side walk here lets perception inspect virtualised tables
   * without asking the model to create JavaScript or enumerate every input in a
   * snapshot.
   */
  async inspectTable(signal?: AbortSignal): Promise<ChannelOutcome> {
    return this.readCapabilityProgram(legacyTableProgram('operations/scan.page.js'), signal);
  }

  /** Whether the fixed read-only scanner can prove a supported editable table is present. */
  async hasScannableTable(signal?: AbortSignal): Promise<boolean> {
    const scan = tableScanFrom(await this.inspectTable(signal));
    return scan?.ok === true;
  }

  /**
   * Visit every window of the current virtual table and enumerate its row keys.
   *
   * Viewport scrolling is read-like: it changes no account data and is never
   * exposed as page-side JavaScript to the model. Every window is still scanned
   * independently; a partial traversal is reported as incomplete, never passed
   * off as a full table.
   */
  async enumerateTable(signal?: AbortSignal): Promise<ChannelOutcome> {
    const initialOutcome = await this.inspectTable(signal);
    const initial = tableScanFrom(initialOutcome);
    if (!initial) return tableOutcome({
      ok: false,
      reason: 'unreadable-table-scan',
      hint: 'The table scan did not return structured data. No scrolling was performed.',
    });
    if (!initial.ok) return initialOutcome;
    if (!initial.totalRows || initial.totalRows < 1) return tableOutcome({
      ok: false,
      reason: 'missing-total-row-count',
      hint: 'The page does not expose a total row count, so complete enumeration cannot be proven.',
    });

    // Enumeration must not inherit the viewport left by a prior write. Starting
    // at the bottom and then visiting 20%..100% skipped the first three rows on
    // the real 30-row table.
    const movedToStart = await this.run(['eval', legacyTableProgram('operations/scroll.page.js', { __SELLGENT_FRACTION__: 0 })], {
      json: true,
      ...(signal ? { signal } : {}),
    });
    if (movedToStart.exitCode !== 0 && movedToStart.exitCode !== null) {
      return tableOutcome({ ok: false, reason: 'table-scroll-failed', hint: movedToStart.stderr || movedToStart.stdout });
    }
    await pause(350, signal);
    const firstOutcome = await this.inspectTable(signal);
    const first = tableScanFrom(firstOutcome);
    if (!first?.ok || first.url !== initial.url || first.totalRows !== initial.totalRows) {
      return tableOutcome({ ok: false, reason: 'table-changed-before-enumeration', hint: 'The table identity changed while moving to its first window.' });
    }

    const seen = new Map<string, string>();
    const collect = (scan: TableScan): string | undefined => {
      for (const row of scan.renderedRows ?? []) {
        const previous = seen.get(row.key);
        if (previous !== undefined && previous !== row.label) {
          return `Row key "${row.key}" described two different rows.`;
        }
        seen.set(row.key, row.label);
      }
      return undefined;
    };
    const firstProblem = collect(first);
    if (firstProblem) return tableOutcome({ ok: false, reason: 'row-key-conflict', hint: firstProblem });

    // Adjacent windows overlap by at least one row. Sampling one viewport-width
    // at a time therefore covers all rows while keeping the number of page
    // re-renders proportional to the table, rather than its cell count.
    const rendered = Math.max(1, first.renderedRows?.length ?? 0);
    const windows = Math.max(1, Math.ceil(first.totalRows / Math.max(1, rendered - 1)));
    let scans = 1;

    for (let step = 1; step <= windows && seen.size < first.totalRows; step++) {
      const fraction = step / windows;
      const moved = await this.run(['eval', legacyTableProgram('operations/scroll.page.js', { __SELLGENT_FRACTION__: fraction })], {
        json: true,
        ...(signal ? { signal } : {}),
      });
      if (moved.exitCode !== 0 && moved.exitCode !== null) {
        return tableOutcome({
          ok: false,
          reason: 'table-scroll-failed',
          hint: moved.stderr || moved.stdout || 'The virtual table did not accept the scroll.',
        });
      }

      // rc-virtual-list renders its next window asynchronously. A bounded wait
      // in deterministic code is preferable to asking the model to guess when
      // the new inputs exist.
      await pause(350, signal);
      const nextOutcome = await this.inspectTable(signal);
      const next = tableScanFrom(nextOutcome);
      scans++;
      if (!next) return tableOutcome({
        ok: false,
        reason: 'unreadable-table-scan',
        hint: 'A later table window did not return structured data.',
      });
      if (!next.ok) return nextOutcome;
      if (next.url !== first.url) return tableOutcome({
        ok: false,
        reason: 'page-changed-during-enumeration',
        hint: 'The page URL changed while the table was being read.',
      });
      if (next.totalRows !== first.totalRows) return tableOutcome({
        ok: false,
        reason: 'row-count-changed-during-enumeration',
        hint: `The page reported ${first.totalRows} rows, then ${String(next.totalRows)}.`,
      });
      const problem = collect(next);
      if (problem) return tableOutcome({ ok: false, reason: 'row-key-conflict', hint: problem });
    }

    const complete = seen.size === first.totalRows;
    return tableOutcome({
      ok: complete,
      ...(complete ? {} : { reason: 'incomplete-enumeration' }),
      totalRows: first.totalRows,
      enumeratedRows: seen.size,
      scans,
      virtual: first.virtual,
      rows: [...seen.entries()].map(([key, label]) => ({ key, label })),
      ...(complete
        ? {}
        : { hint: `Only ${seen.size} of ${first.totalRows} unique rows were observed.` }),
    }, complete ? 0 : 1);
  }

  /**
   * Read every requested text cell before a table write is offered for approval.
   *
   * This resolves semantic row/column addresses afresh in each virtual window;
   * no snapshot ref or DOM node survives between windows. Missing, ambiguous,
   * readonly, and non-text controls become explicit skips and cannot enter the
   * write manifest.
   */
  async prepareTableTextFill(
    spec: TableTextFillSpec,
    signal?: AbortSignal,
  ): Promise<{ ok: true; plan: TableTextPlan } | { ok: false; message: string }> {
    const firstOutcome = await this.inspectTable(signal);
    const first = tableScanFrom(firstOutcome);
    if (!first || !first.url || !first.totalRows || first.totalRows < 1) {
      return { ok: false, message: 'The table must expose a stable URL and total row count before a batch can be prepared.' };
    }
    if (first.reason === 'duplicate-row-keys') {
      return { ok: false, message: 'The table does not expose unique semantic row keys. Nothing was written.' };
    }
    const request = requestedTableValues(spec, first.columns ?? []);
    if (!request.ok) return request;
    const requested = request.values;

    const targets = new Map<string, TableTextTarget>();
    const skips = new Map<string, TableTextSkip>();
    const rows = new Set<string>();
    const collect = (window: TableTextWindow): string | undefined => {
      if (window.url !== first.url || window.totalRows !== first.totalRows) {
        return 'The page changed while the table was being prepared. Nothing was written.';
      }
      for (const row of window.rows) rows.add(row);
      for (const skip of window.skips) {
        const prior = skips.get(skip.target);
        if (prior && prior.reason !== skip.reason) return `Ambiguous table target ${skip.target}.`;
        skips.set(skip.target, skip);
      }
      for (const target of window.targets) {
        const prior = targets.get(target.id);
        if (prior && (prior.before !== target.before || prior.after !== target.after)) {
          return `Ambiguous table target ${target.id}.`;
        }
        targets.set(target.id, target);
      }
      return undefined;
    };

    const movedToStart = await this.run(['eval', legacyTableProgram('operations/scroll.page.js', { __SELLGENT_FRACTION__: 0 })], {
      json: true,
      ...(signal ? { signal } : {}),
    });
    if (movedToStart.exitCode !== 0 && movedToStart.exitCode !== null) {
      return { ok: false, message: movedToStart.stderr || movedToStart.stdout || 'The virtual table did not accept the scroll.' };
    }
    await pause(350, signal);
    const firstWindow = await this.readTableTextWindow(requested, signal);
    if (!firstWindow.ok) return { ok: false, message: firstWindow.message };
    const firstProblem = collect(firstWindow.window);
    if (firstProblem) return { ok: false, message: firstProblem };

    const rendered = Math.max(1, firstWindow.window.rows.length);
    // Preflight does not know the complete row order yet, so it cannot seek a
    // missing SKU by name. Sample at half-window intervals to ensure adjacent
    // virtual windows overlap substantially; execution can then use the row
    // order collected here for exact pending-row seeks.
    const windows = Math.max(1, Math.ceil(first.totalRows / Math.max(1, Math.floor(rendered / 2))));
    for (let step = 1; step <= windows && rows.size < first.totalRows; step++) {
      const moved = await this.run(['eval', legacyTableProgram('operations/scroll.page.js', { __SELLGENT_FRACTION__: step / windows })], {
        json: true,
        ...(signal ? { signal } : {}),
      });
      if (moved.exitCode !== 0 && moved.exitCode !== null) {
        return { ok: false, message: moved.stderr || moved.stdout || 'The virtual table did not accept the scroll.' };
      }
      await pause(350, signal);
      const next = await this.readTableTextWindow(requested, signal);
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
      return { ok: false, message: `Requested table rows were not found: ${missingRows.join(', ')}. Nothing was written.` };
    }
    const expected = requested.reduce((count, target) => count + (target.row ? 1 : first.totalRows!), 0);
    if (targets.size + skips.size !== expected) {
      return { ok: false, message: 'The table did not provide one unambiguous result for every requested cell. Nothing was written.' };
    }

    const exactIds = new Set(spec.cells.map((cell) =>
      `${cell.rowKey}\u0001${cell.columnKey}\u0001${cell.slot}`,
    ));
    const sortedTargets = [...targets.values()]
      .map((target) => exactIds.has(target.id) ? { ...target, exact: true } : target)
      .sort((a, b) => a.id.localeCompare(b.id));
    const sortedSkips = [...skips.values()].sort((a, b) => a.target.localeCompare(b.target));
    const intentionalSkips = [...new Set(spec.skipColumns)].sort();
    const binding = tableManifestBinding(first.url, first.totalRows, sortedTargets, sortedSkips, intentionalSkips);
    return {
      ok: true,
      plan: {
        [TABLE_TEXT_PLAN]: true,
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

  /** Execute an approved preflighted manifest, then read every changed cell back. */
  async applyTableTextFill(
    plan: TableTextPlan,
    credential: ApprovalCredential,
    signal?: AbortSignal,
  ): Promise<ChannelOutcome> {
    if (!isTableTextPlan(plan)) {
      return { kind: 'refused', message: 'Invalid table write manifest.' };
    }
    if (!isValidCredential(credential)) {
      return { kind: 'refused', message: 'Invalid or already-used approval credential.' };
    }
    if (credential.target !== `table-text-manifest:${plan.binding}` || credential.pageDigest !== plan.url) {
      return { kind: 'refused', message: 'The approval does not bind this table manifest and page.' };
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
      return { kind: 'refused', message: 'The prepared table manifest does not bind every target to the complete stable row order.' };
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
        const moved = await this.run(['eval', legacyTableProgram('operations/seek.page.js', {
          __SELLGENT_ROW_KEY__: row,
          __SELLGENT_FRACTION__: fraction,
        })], {
          json: true,
          ...(signal ? { signal } : {}),
        });
        if (moved.exitCode !== 0 && moved.exitCode !== null) {
          return moved.stderr || moved.stdout || `The virtual table could not seek to ${row}.`;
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
      const outcomes = await this.runTableTextPrograms('write', pending, signal);
      if (!outcomes.ok) return outcomes.message;
      for (const outcome of outcomes.windows) {
        if (outcome.url !== plan.url || outcome.totalRows !== plan.totalRows) {
          return 'The table identity changed while the approved write was running.';
        }
        for (const id of outcome.written) written.add(id);
        if (outcome.error) return outcome.error;
      }
      return undefined;
    };

    const movedToStart = await this.run(['eval', legacyTableProgram('operations/scroll.page.js', { __SELLGENT_FRACTION__: 0 })], {
      json: true,
      ...(signal ? { signal } : {}),
    });
    if (movedToStart.exitCode !== 0 && movedToStart.exitCode !== null) {
      return { kind: 'refused', message: movedToStart.stderr || movedToStart.stdout || 'The virtual table did not accept the scroll.' };
    }
    await pause(350, signal);
    consumeCredential(credential);
    let failure = await writeWindow();
    if (!failure && written.size < targets.size) {
      failure = await coverPendingRows(written, writeWindow, 'write');
    }

    let observed: TableTextWindow | undefined;
    const readBack = new Set<string>();
    if (!failure && written.size === targets.size) {
      const checkWindow = async (): Promise<string | undefined> => {
        const pending = [...targets.values()].filter((target) => !readBack.has(target.id));
        if (pending.length === 0) return undefined;
        const outcomes = await this.runTableTextPrograms('read', pending, signal);
        if (!outcomes.ok) return outcomes.message;
        for (const next of outcomes.windows) {
          observed = next;
          if (observed.url !== plan.url || observed.totalRows !== plan.totalRows) {
            return 'The table identity changed before readback completed.';
          }
          for (const target of observed.targets) {
            const expected = targets.get(target.id);
            if (!expected || !tableTextValuesEqual(target.before, expected.after)) {
              return `Readback did not match the approved value for ${target.id}: expected ${expected?.after ?? '(missing)'}, observed ${target.before}.`;
            }
            readBack.add(target.id);
          }
          if (observed.error) return observed.error;
        }
        return undefined;
      };
      const movedToReadStart = await this.run(['eval', legacyTableProgram('operations/scroll.page.js', { __SELLGENT_FRACTION__: 0 })], {
        json: true,
        ...(signal ? { signal } : {}),
      });
      if (movedToReadStart.exitCode !== 0 && movedToReadStart.exitCode !== null) {
        failure = movedToReadStart.stderr || movedToReadStart.stdout || 'The virtual table did not accept the scroll.';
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
      audit: tableTextAudit(credential),
      verdict: complete
        ? { ok: true, observed: `${readBack.size} approved text cells read back across ${plan.totalRows} rows.` }
        : { ok: false, failure: written.size > 0 ? 'intent' : 'execution', observed: failure || 'The complete table manifest was not verified.', nextStep: 'Stop. Inspect the table before any further write.' },
    };
  }

  private async readTableTextWindow(
    requested: readonly TableTextRequestedValue[],
    signal?: AbortSignal,
  ): Promise<{ ok: true; window: TableTextWindow } | { ok: false; message: string }> {
    const outcomes = await this.runTableTextPrograms('read', requested, signal);
    if (!outcomes.ok) return outcomes;
    try {
      return { ok: true, window: mergeTableTextWindows(outcomes.windows) };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : 'The table changed while being read.' };
    }
  }

  /**
   * Keep the page program below the operating system's argv limit.
   *
   * Table targets are data embedded in the closed program, not separate CLI
   * arguments. A large exact-cell request can therefore make one `eval`
   * argument too large for spawn. Batching changes only transport: every
   * target still comes from the approved manifest and is read back separately.
   */
  private async runTableTextPrograms(
    mode: 'read' | 'write',
    targets: readonly (TableTextRequestedValue | TableTextTarget)[],
    signal?: AbortSignal,
  ): Promise<{ ok: true; windows: TableTextWindow[] } | { ok: false; message: string }> {
    const windows: TableTextWindow[] = [];
    let chunks: (TableTextRequestedValue | TableTextTarget)[][];
    try {
      chunks = tableTextProgramChunks(mode, targets);
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : 'The table request was too large to send safely.' };
    }
    for (const chunk of chunks) {
      const result = await this.run(['eval', legacyTableProgram('operations/text.page.js', {
        __SELLGENT_PAYLOAD__: { mode, targets: chunk },
      })], {
        json: true,
        ...(signal ? { signal } : {}),
      });
      const window = tableTextWindowFrom(result.stdout);
      const action = mode === 'write' ? 'write' : 'read';
      if (result.exitCode !== 0 && result.exitCode !== null) {
        return { ok: false, message: result.stderr || result.stdout || `The table ${action} did not run.` };
      }
      if (!window?.ok) {
        return { ok: false, message: window?.error || window?.message || `The table ${action} failed.` };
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



interface TableScanRow {
  key: string;
  label: string;
}

interface TableScanColumn {
  key: string;
  label: string;
}

interface TableScan {
  ok: boolean;
  reason?: string;
  url?: string;
  totalRows?: number | null;
  virtual?: boolean;
  columns?: TableScanColumn[];
  renderedRows?: TableScanRow[];
}

/** Pull the fixed scan program's JSON out of agent-browser's JSON envelope. */
function tableScanFrom(outcome: ChannelOutcome): TableScan | undefined {
  if (outcome.kind !== 'ran') return undefined;
  return findTableScan(outcome.result.stdout);
}

function findTableScan(value: unknown): TableScan | undefined {
  if (typeof value === 'string') {
    try {
      return findTableScan(JSON.parse(value));
    } catch {
      const start = value.indexOf('{');
      return start === -1 ? undefined : findTableScan(value.slice(start));
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  const scanReason = typeof candidate.reason === 'string' && /table|row-key/.test(candidate.reason);
  const scanShape = 'renderedRows' in candidate || 'totalRows' in candidate || scanReason;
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
        }) ? { columns: candidate.columns as TableScanColumn[] } : {}),
        ...(Array.isArray(rows) ? { renderedRows: rows as TableScanRow[] } : {}),
      };
    }
  }
  for (const key of ['data', 'result', 'value']) {
    const nested = findTableScan(candidate[key]);
    if (nested) return nested;
  }
  return undefined;
}

interface TableTextRequestedValue {
  row?: string;
  column: string;
  slot: number;
  after: string;
}

interface TableTextWindow {
  ok: boolean;
  url?: string;
  totalRows?: number | null;
  rows: string[];
  targets: TableTextTarget[];
  skips: TableTextSkip[];
  written: string[];
  error?: string;
  message?: string;
}

function requestedTableValues(
  spec: TableTextFillSpec,
  columns: readonly TableScanColumn[],
): { ok: true; values: TableTextRequestedValue[] } | { ok: false; message: string } {
  const values: TableTextRequestedValue[] = [];
  const uniform = new Set<string>();
  for (const column of ['retail', 'declared', 'stock', 'weight'] as const) {
    const value = spec.values?.[column];
    if (typeof value === 'string') {
      uniform.add(`${column}\u00010`);
      values.push({ column, slot: 0, after: value });
    }
  }
  for (const [slot, value] of (spec.values?.package ?? []).entries()) {
    uniform.add(`package\u0001${slot}`);
    values.push({ column: 'package', slot, after: value });
  }
  const knownColumns = new Set(columns.map((column) => column.key));
  const exact = new Set<string>();
  for (const cell of spec.cells) {
    if (!cell.rowKey.trim() || !cell.columnKey.trim() || !Number.isInteger(cell.slot) || cell.slot < 0) {
      return { ok: false, message: 'Every exact table cell needs a non-empty rowKey and columnKey plus a non-negative integer slot.' };
    }
    if (!knownColumns.has(cell.columnKey)) {
      return { ok: false, message: `Requested table column was not detected: ${cell.columnKey}. Nothing was written.` };
    }
    const field = `${cell.columnKey}\u0001${cell.slot}`;
    if (uniform.has(field)) {
      return { ok: false, message: `Exact table cell overlaps a uniform value: ${cell.rowKey} / ${cell.columnKey}[${cell.slot + 1}].` };
    }
    const id = `${cell.rowKey}\u0001${field}`;
    if (exact.has(id)) {
      return { ok: false, message: `Exact table cell was requested more than once: ${cell.rowKey} / ${cell.columnKey}[${cell.slot + 1}].` };
    }
    exact.add(id);
    values.push({ row: cell.rowKey, column: cell.columnKey, slot: cell.slot, after: cell.value });
  }
  return values.length > 0
    ? { ok: true, values }
    : { ok: false, message: 'Choose at least one uniform base value or exact text-table cell.' };
}

function tableManifestBinding(
  url: string,
  totalRows: number,
  targets: readonly TableTextTarget[],
  skips: readonly TableTextSkip[],
  intentionalSkips: readonly string[],
): string {
  // This is an identity binding, not a secrecy boundary. JSON is used instead
  // of an ad-hoc joined string so row labels cannot make two manifests collide.
  return JSON.stringify({ url, totalRows, targets, skips, intentionalSkips: [...intentionalSkips].sort() });
}

function isTableTextPlan(value: unknown): value is TableTextPlan {
  return typeof value === 'object' && value !== null && TABLE_TEXT_PLAN in value;
}

function tableTextAudit(credential: ApprovalCredential): WriteAudit {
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

function tableTextValuesEqual(observed: string, approved: string): boolean {
  if (observed === approved) return true;
  const left = observed.trim();
  const right = approved.trim();
  if (left === '' || right === '') return false;
  const leftNumber = Number(left);
  const rightNumber = Number(right);
  return Number.isFinite(leftNumber) && Number.isFinite(rightNumber) && leftNumber === rightNumber;
}

function tableTextWindowFrom(value: unknown): TableTextWindow | undefined {
  const found = findTableTextWindow(value);
  if (!found) return undefined;
  const rows = Array.isArray(found.rows) && found.rows.every((row) => typeof row === 'string') ? found.rows : [];
  const targets = Array.isArray(found.targets) ? found.targets.filter(isTableTextTarget) : [];
  const skips = Array.isArray(found.skips) ? found.skips.filter(isTableTextSkip) : [];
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

function findTableTextWindow(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    try {
      return findTableTextWindow(JSON.parse(value));
    } catch {
      const start = value.indexOf('{');
      return start === -1 ? undefined : findTableTextWindow(value.slice(start));
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.ok === 'boolean' && ('targets' in candidate || 'message' in candidate)) return candidate;
  for (const key of ['data', 'result', 'value']) {
    const nested = findTableTextWindow(candidate[key]);
    if (nested) return nested;
  }
  return undefined;
}

function isTableTextTarget(value: unknown): value is TableTextTarget {
  if (!value || typeof value !== 'object') return false;
  const target = value as Record<string, unknown>;
  return typeof target.id === 'string' && typeof target.row === 'string'
    && typeof target.column === 'string' && typeof target.slot === 'number'
    && typeof target.before === 'string' && typeof target.after === 'string';
}

function isTableTextSkip(value: unknown): value is TableTextSkip {
  return !!value && typeof value === 'object'
    && typeof (value as Record<string, unknown>).target === 'string'
    && typeof (value as Record<string, unknown>).reason === 'string';
}

// Windows imposes a 32 KiB command-line limit and other platforms have their
// own argv budgets. Leave room for the browser binary's global flags and the
// environment rather than depending on the current machine's larger limit.
const MAX_TABLE_TEXT_EVAL_BYTES = 24 * 1024;

function tableTextProgramChunks<T extends TableTextRequestedValue | TableTextTarget>(
  mode: 'read' | 'write',
  targets: readonly T[],
): T[][] {
  const chunks: T[][] = [];
  let chunk: T[] = [];
  for (const target of targets) {
    const candidate = [...chunk, target];
    if (chunk.length > 0 && tableTextProgramSize(mode, candidate) > MAX_TABLE_TEXT_EVAL_BYTES) {
      chunks.push(chunk);
      chunk = [target];
    } else {
      chunk = candidate;
    }
    if (tableTextProgramSize(mode, chunk) > MAX_TABLE_TEXT_EVAL_BYTES) {
      throw new Error('One table cell is too large to send safely to the browser. Shorten its row label or value and try again.');
    }
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

function tableTextProgramSize(
  mode: 'read' | 'write',
  targets: readonly (TableTextRequestedValue | TableTextTarget)[],
): number {
  return Buffer.byteLength(legacyTableProgram('operations/text.page.js', {
    __SELLGENT_PAYLOAD__: { mode, targets },
  }), 'utf8');
}

function mergeTableTextWindows(windows: readonly TableTextWindow[]): TableTextWindow {
  const first = windows[0];
  if (!first) throw new Error('A table read produced no windows.');
  const rows = new Set<string>();
  const targets = new Map<string, TableTextTarget>();
  const skips = new Map<string, TableTextSkip>();
  const written = new Set<string>();
  for (const window of windows) {
    if (window.url !== first.url || window.totalRows !== first.totalRows) {
      throw new Error('The table identity changed while the table window was being read.');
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







function tableOutcome(value: Record<string, unknown>, exitCode = 1): ChannelOutcome {
  return {
    kind: 'ran',
    verbClass: 'read',
    result: { exitCode, stdout: JSON.stringify(value), stderr: '' },
  };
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
