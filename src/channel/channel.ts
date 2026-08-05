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

  /**
   * Inspect the current page's large editable table.
   *
   * `eval` is deliberately not a model-visible browser verb. This method is the
   * only caller, and its source is the fixed `READ_ONLY_TABLE_SCAN` program
   * below: it has no input, does not scroll, and never mutates the document.
   * Keeping the page-side walk here lets perception inspect virtualised tables
   * without asking the model to create JavaScript or enumerate every input in a
   * snapshot.
   */
  async inspectTable(signal?: AbortSignal): Promise<ChannelOutcome> {
    const result = await this.run(['eval', READ_ONLY_TABLE_SCAN], {
      json: true,
      ...(signal ? { signal } : {}),
    });
    return { kind: 'ran', verbClass: 'read', result };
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
    const firstOutcome = await this.inspectTable(signal);
    const first = tableScanFrom(firstOutcome);
    if (!first) return tableOutcome({
      ok: false,
      reason: 'unreadable-table-scan',
      hint: 'The table scan did not return structured data. No scrolling was performed.',
    });
    if (!first.ok) return firstOutcome;
    if (!first.totalRows || first.totalRows < 1) return tableOutcome({
      ok: false,
      reason: 'missing-total-row-count',
      hint: 'The page does not expose a total row count, so complete enumeration cannot be proven.',
    });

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
      const moved = await this.run(['eval', tableScrollProgram(fraction)], {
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

/**
 * Fixed, read-only page program used by `Channel.inspectTable`.
 *
 * It recognises the editable columns of AliExpress's SKU price grid, then
 * reports structure rather than individual input refs. In particular, it uses
 * the grid's own row labels as keys and compares the page's total-SKU counter
 * with the DOM window, which is the signal that rows are virtualised.
 *
 * This must remain a closed program: do not interpolate model or page text into
 * it, and do not add DOM mutation, focus, or scrolling here.
 */
const READ_ONLY_TABLE_SCAN = String.raw`(() => {
  const text = (el) => ((el && el.textContent) || '').replace(/\s+/g, ' ').trim();
  const box = (el) => { try { return el.getBoundingClientRect(); } catch { return null; } };
  const laidOut = (el) => {
    const r = box(el);
    if (!r || r.width <= 0 || r.height <= 0) return false;
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  };
  const deepAll = (selector, root = document) => {
    const found = [], seen = new Set();
    const walk = (node) => {
      if (!node || seen.has(node)) return;
      seen.add(node);
      try { found.push(...node.querySelectorAll(selector)); } catch { return; }
      let all = [];
      try { all = node.querySelectorAll('*'); } catch { return; }
      for (const el of all) if (el.shadowRoot) walk(el.shadowRoot);
    };
    walk(root);
    return found;
  };
  const headerKey = (raw) => {
    const value = raw.replace(/^[\s*✱＊]+/, '').replace(/\s+/g, ' ').trim();
    const bare = value.replace(/\s*[（(]\s*CNY\s*[）)]\s*/gi, '').replace(/\s+/g, '');
    if (/^零售价$/.test(bare)) return 'retail';
    if (/^货值$/.test(bare)) return 'declared';
    if (/^(商家仓库存|库存)$/.test(bare)) return 'stock';
    if (/^是否原箱$/.test(bare)) return 'origbox';
    if (/^重量/.test(bare)) return 'weight';
    if (/^包装尺寸/.test(bare)) return 'package';
    if (/^物流属性$/.test(bare)) return 'logistics';
    if (/^(SKU编码|SKU编号)$/i.test(bare)) return 'code';
    if (/^运费/.test(bare)) return 'shipping';
    if (/^规格/.test(bare)) return 'spec';
    const country = /^(.+?)零售价$/.exec(bare);
    return country && country[1] && country[1].length <= 16 ? 'country:' + country[1] : null;
  };
  const headerSelector = 'th,[role=columnheader],[class*=columnheader],[class*="table-th"],[class*="head-cell"],[class*="header-cell"]';
  const columns = (root) => {
    const seen = new Set(), out = [];
    for (const el of deepAll(headerSelector, root)) {
      if (!laidOut(el)) continue;
      const label = text(el), key = headerKey(label);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push({ key, label });
    }
    return out;
  };
  const skuKey = (label) => {
    let value = (label || '').trim();
    const marker = value.indexOf('**');
    if (marker > 0) value = value.slice(0, marker);
    value = value.replace(/\s*\d+\s*\/\s*\d+\s*$/, '');
    const suffix = /-(?=[^\x00-\x7f])/.exec(value);
    if (suffix) value = value.slice(0, suffix.index);
    return value.trim();
  };
  const rowKey = (row, label) => {
    // A SKU can be the combination of several sales attributes. On the live
    // page the first cell holds a colour (for example 1602A) and the second
    // holds its model; using only the first made five distinct rows share one
    // apparent key. Every cell before the first editable control belongs to
    // that identity prefix, so preserve the whole combination.
    const cells = [...row.children].filter(laidOut);
    const firstControl = cells.findIndex((cell) => {
      try {
        return !!cell.querySelector('input:not([type=hidden]),textarea,[role=combobox],button');
      } catch {
        return false;
      }
    });
    if (firstControl > 0) {
      const parts = cells.slice(0, firstControl).map(text).filter(Boolean);
      if (parts.length > 0) return parts.join(' / ').slice(0, 120);
    }
    return skuKey(label);
  };
  const rowSelector = 'tr,[role=row],[class*="table-row"],[class*="tableRow"]';
  const rows = (root, headers) => {
    const headerBottom = Math.max(...headers.map((h) => (box(h.el) || { bottom: -Infinity }).bottom));
    const out = [];
    for (const el of deepAll(rowSelector, root)) {
      if (!laidOut(el)) continue;
      try { if (el.querySelector(rowSelector)) continue; } catch { continue; }
      const r = box(el);
      if (!r || r.bottom <= headerBottom + 1) continue;
      const label = text(el);
      if (!label || /^(——\s*到底了\s*——|没有更多|暂无数据|总sku数量)/.test(label)) continue;
      const key = rowKey(el, label);
      if (!key) continue;
      out.push({ key, label: label.slice(0, 120) });
    }
    return out;
  };
  const rootSelector = '.ait-table,table,[role=grid]';
  const grids = [];
  for (const candidate of deepAll(rootSelector)) {
    if (!laidOut(candidate) || grids.some((grid) => grid.el.contains(candidate))) continue;
    const headers = [];
    for (const el of deepAll(headerSelector, candidate)) {
      if (!laidOut(el)) continue;
      const label = text(el), key = headerKey(label);
      if (key) headers.push({ el, key, label });
    }
    const seen = new Set();
    const uniqueHeaders = headers.filter((header) => !seen.has(header.key) && seen.add(header.key));
    if (uniqueHeaders.length === 0) continue;
    grids.push({
      el: candidate,
      columns: uniqueHeaders.map(({ key, label }) => ({ key, label })),
      rows: rows(candidate, uniqueHeaders),
    });
  }
  if (grids.length === 0) {
    return JSON.stringify({ ok: false, reason: 'no-supported-table', hint: 'Open the SKU price and inventory table first.' });
  }
  const duplicateKeys = grids.map((grid) => {
    const seen = new Set(), duplicates = new Set();
    for (const row of grid.rows) {
      if (seen.has(row.key)) duplicates.add(row.key);
      seen.add(row.key);
    }
    return [...duplicates];
  });
  const allNamed = grids.every((grid, index) =>
    grid.rows.length > 0 && grid.rows.every((row) => row.key) && duplicateKeys[index].length === 0,
  );
  let joinBy = 'unavailable', renderedRows = [];
  if (grids.length === 1 && allNamed) {
    joinBy = 'sku';
    renderedRows = grids[0].rows;
  } else if (allNamed) {
    joinBy = 'sku';
    const others = grids.slice(1).map((grid) => new Set(grid.rows.map((row) => row.key)));
    renderedRows = grids[0].rows.filter((row) => others.every((keys) => keys.has(row.key)));
  }
  if (joinBy === 'unavailable' || renderedRows.length === 0) {
    return JSON.stringify({
      ok: false,
      reason: duplicateKeys.some((keys) => keys.length > 0) ? 'duplicate-row-keys' : 'ambiguous-row-keys',
      grids: grids.map((grid) => ({ columns: grid.columns, renderedRows: grid.rows.length })),
      duplicateKeys,
      hint: 'The visible table rows could not be joined by a stable SKU key.',
    });
  }
  const totalMatch = /总sku数量\s*[:：]\s*(\d+)/i.exec((document.body && document.body.innerText) || '');
  const totalRows = totalMatch ? Number(totalMatch[1]) : null;
  const holders = deepAll('.ait-table-tbody-virtual-holder,[class*="virtual-holder"]')
    .filter((el) => laidOut(el) && !/(-inner|_inner)\b/.test(String(el.className || '')));
  const virtual = (totalRows !== null && totalRows > renderedRows.length)
    || holders.some((holder) => holder.scrollHeight > holder.clientHeight + 2);
  return JSON.stringify({
    ok: true,
    url: location.href,
    joinBy,
    totalRows,
    virtual,
    grids: grids.map((grid) => ({ columns: grid.columns, renderedRows: grid.rows.length })),
    columns: [...new Map(grids.flatMap((grid) => grid.columns).map((column) => [column.key, column])).values()],
    renderedRows,
  });
})()`;

interface TableScanRow {
  key: string;
  label: string;
}

interface TableScan {
  ok: boolean;
  reason?: string;
  url?: string;
  totalRows?: number | null;
  virtual?: boolean;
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

function tableScrollProgram(fraction: number): string {
  return String.raw`(() => {
    const fraction = ${JSON.stringify(fraction)};
    const found = [], seen = new Set();
    const walk = (root) => {
      if (!root || seen.has(root)) return;
      seen.add(root);
      let hits = [];
      try { hits = root.querySelectorAll('.ait-table-tbody-virtual-holder,[class*="virtual-holder"]'); } catch { return; }
      found.push(...hits);
      let all = [];
      try { all = root.querySelectorAll('*'); } catch { return; }
      for (const el of all) if (el.shadowRoot) walk(el.shadowRoot);
    };
    walk(document);
    const holders = found.filter((el) => {
      const style = getComputedStyle(el);
      return style.display !== 'none' && style.visibility !== 'hidden'
        && !/(-inner|_inner)\b/.test(String(el.className || ''));
    });
    for (const holder of holders) {
      const max = Math.max(0, holder.scrollHeight - holder.clientHeight);
      holder.scrollTop = Math.round(max * fraction);
    }
    return JSON.stringify({ ok: true, holders: holders.length, fraction });
  })()`;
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
