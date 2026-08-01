import { stdout } from 'node:process';
import { readFile, appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Session } from '../agent/history.js';
import type { Kernel, KernelUI } from '../kernel/loop.js';
import type { PermissionLevel } from '../config/config.js';
import { parsePermissionLevel } from '../config/config.js';
import { resolveCtrlCAction, type CtrlCState } from '../agent/interrupt.js';
import { bold, dim, cyan, green, gray, yellow, red, glyph } from './style.js';
import { renderBanner } from './banner.js';
import { Spinner } from './spinner.js';
import { RawInput } from './rawInput.js';
import { InputHistory } from './lineEditor.js';
import type { MemoryStore } from '../memory/memoryStore.js';
import type { TemplateStore } from '../memory/templateStore.js';
import type { LlmClient } from '../llm/client.js';
import { setEnv } from '../env/writter.js';

/**
 * The terminal surface: one conversation, nothing else.
 *
 * Salvaged from the old CLI: raw-mode line editing, cross-restart history, and
 * the Ctrl-C semantics (interrupt a running turn; press again while idle to
 * exit). Left behind: the whole command surface — prefix string matching for
 * `undo`, `sessions ...`, `workspace ...`. Those were an interface the product
 * no longer has. One entrance means one entrance.
 *
 * One command came back: `/permission`. The level it sets is the only thing a
 * user cannot express by talking to the agent, because the agent is precisely
 * what it constrains — asking the model to widen its own permissions is not a
 * request the model may be allowed to honour. It stays a slash command so it is
 * visibly not part of the conversation.
 */

/** How many history lines to recall, so the file cannot slow startup forever. */
const MAX_PERSISTED_HISTORY_LINES = 100;

/**
 * Encode one history entry for the file: escape `\` then `\n` so that
 * multi-line inputs survive being stored as a single file line.
 */
function encodeHistoryLine(line: string): string {
  return line.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
}

/**
 * Decode one file line back to the original input, reversing encodeHistoryLine.
 * Handles `\\n` → literal `\n` (not a newline) and `\\\\` → `\\`.
 */
function decodeHistoryLine(line: string): string {
  return line.replace(/\\(n|\\)/g, (_, c: string) => (c === 'n' ? '\n' : '\\'));
}

/**
 * Format a notice line with an icon sized to its importance.
 *
 * - warning: yellow ⚠  — intent failure; the user needs to act on this
 * - error:   red ✗     — turn ended on an unhandled exception
 * - info:    dim text  — background housekeeping (audit log, session save)
 */
function renderNotice(message: string, kind: 'warning' | 'error' | 'info'): string {
  switch (kind) {
    case 'warning':
      return `\n${yellow(glyph.warn + '  ' + message)}`;
    case 'error':
      return `\n${red('✗  ' + message)}`;
    case 'info':
    default:
      return `\n${dim(message)}`;
  }
}

/**
 * Hostname of an origin, or the origin unchanged when it will not parse.
 *
 * The memory file can be hand-edited, and one unparseable line must not take
 * down the listing that would let the user find and delete it.
 */
function safeHostname(origin: string): string {
  try {
    return new URL(origin).hostname;
  } catch {
    return origin;
  }
}

/** Ordered least to most permissive, so "is this a loosening" is a comparison. */
const LEVEL_ORDER: readonly PermissionLevel[] = [
  'default',
  'accept-writes',
  'full-access',
];

/**
 * How the CLI reads and changes the permission level.
 *
 * An interface rather than the Gate itself: the terminal surface has no business
 * holding the thing that issues approval credentials.
 */
export interface PermissionControl {
  current(): PermissionLevel;
  describe(level?: PermissionLevel): string;
  set(level: PermissionLevel): void;
}

/**
 * How the CLI reads and changes the browser profile path.
 */
export interface ProfileControl {
  current(): string;
  set(path: string): void;
}

export class Cli {
  private readonly input = new RawInput();
  private readonly history = new InputHistory();
  private readonly spinner = new Spinner();
  /** Whether this turn already streamed text, so we don't print it twice. */
  private streamed = false;
  /** Cancels the running turn. Rebuilt per turn so no stale signal leaks. */
  private controller: AbortController | null = null;
  /** Lines typed this session, appended on exit. */
  private newInputLines: string[] = [];
  /**
   * Text of the last progress line, without its leading glyph (stored so
   * onProgressDone can reprint the whole line with a different icon).
   * Null when no progress line is pending rewrite.
   */
  private lastProgressText: string | null = null;
  /** The kernel instance, set by start() for /memory template command. */
  private kernel?: Kernel;

  /**
   * @param exitWindowMs Double-press window for Ctrl-C to exit, in ms.
   * @param historyFile Optional. Stores only the raw instruction text the user
   *   typed — no model output, no browser results, no credentials. The path
   *   must be gitignored.
   * @param permissions Permission level controller. Required for the
   *   `/permission` command and the banner.
   * @param memory Memory store for cross-session recall. Required for the
   *   `/memory` command.
   * @param profile Profile controller. Required for the `/profile` command.
   * @param templateStore Optional. Required for `/memory template` command.
   * @param llm Optional. Required for `/memory template` command.
   * @param account Optional. Required for `/memory template` command.
   */
  constructor(
    private readonly exitWindowMs: number = 1000,
    private readonly historyFile?: string,
    private readonly permissions?: PermissionControl,
    private readonly memory?: MemoryStore,
    private readonly profile?: ProfileControl,
    private readonly templateStore?: TemplateStore,
    private readonly llm?: LlmClient,
    private readonly account?: string,
  ) {}

  /**
   * The default state: one line of progress.
   *
   * Detail is available in the audit log rather than on screen. Someone
   * watching a task run wants to know it is moving, not to read a snapshot.
   */
  buildUI(): KernelUI {
    const isTTY = Boolean(stdout.isTTY);
    return {
      onTextDelta: (delta) => {
        if (!this.streamed) {
          this.spinner.stop();
          this.lastProgressText = null;
          stdout.write('\n' + bold(cyan('Assistant')) + dim(' › '));
          this.streamed = true;
        }
        stdout.write(delta);
      },
      onProgress: (purpose, command) => {
        this.spinner.stop();
        this.lastProgressText = null;
        const text = `${purpose}${dim(`  ${command[0]}`)}`;
        // console.log adds a trailing \n, so the spinner starts on the line below.
        console.log(`\n${green(glyph.toolCall)} ${text}`);
        this.lastProgressText = text;
        this.spinner.start('Working');
      },
      onProgressDone: (ok: boolean) => {
        const text = this.lastProgressText;
        this.lastProgressText = null;
        if (!isTTY || text === null) return;
        this.spinner.stop();
        // spinner.stop() cleared its line and parked the cursor at col 0
        // of the line below the progress line. Move up, rewrite, come back.
        const icon = ok ? green('✓') : red('✗');
        stdout.write(`\x1b[1A\r\x1b[2K${icon} ${text}\n`);
        this.spinner.start('Working');
      },
      onNotice: (message, kind = 'info') => {
        this.spinner.stop();
        this.lastProgressText = null;
        const line = renderNotice(message, kind);
        console.log(line);
      },
    };
  }

  /** Reads a short inline answer. Ctrl-C or EOF returns '' — the safe default. */
  ask = async (prompt: string): Promise<string> => {
    const signal = this.controller?.signal;
    const res = await this.input.readInline(`\n${prompt}`, signal ? { signal } : {});
    return res.kind === 'line' ? res.value : '';
  };

  /**
   * Clear transient output before something else takes the screen.
   *
   * The gate calls this before drawing a confirmation card: the spinner writes
   * over the same line the question is asked on, so a running "Working" line
   * would sit on top of a prompt that is waiting for an answer.
   */
  stopSpinner = (): void => {
    this.spinner.stop();
  };

  async start(kernel: Kernel, session: Session, continuing = false): Promise<void> {
    this.kernel = kernel;
    await this.loadPersistedHistory();
    console.log(this.banner());
    if (continuing) {
      console.log(dim(`Continuing the last conversation (${session.turnCount()} turns).\n`));
    }

    const ctrlC: CtrlCState = { running: false, lastCtrlCAt: null };
    this.input.start();

    // This fires only when no read is active — i.e. a turn is running — so it
    // always means cancel. Ctrl-C inside the input box comes back from readBox
    // as `interrupt` and is judged by the same function below.
    this.input.onCtrlC = () => {
      if (resolveCtrlCAction(ctrlC, Date.now(), this.exitWindowMs) === 'cancel-run') {
        this.spinner.stop();
        this.controller?.abort();
      }
      ctrlC.lastCtrlCAt = Date.now();
    };

    try {
      for (;;) {
        const res = await this.input.readBox(this.history);
        if (res.kind === 'eof') break;
        if (res.kind === 'interrupt') {
          const action = resolveCtrlCAction(ctrlC, Date.now(), this.exitWindowMs);
          ctrlC.lastCtrlCAt = Date.now();
          if (action === 'warn-exit') {
            console.log(dim('\n(press Ctrl+C again to exit)'));
            continue;
          }
          break;
        }
        if (res.kind === 'aborted') continue;

        const instruction = res.value.trim();
        if (instruction === '') {
          ctrlC.lastCtrlCAt = null;
          continue;
        }
        ctrlC.lastCtrlCAt = null;

        // Slash commands: /permission, /memory, and /profile. These cannot be conversational
        // requests: /permission because the agent is what it constrains, /memory
        // because the user must be able to see and delete what was stored, /profile
        // because it persists to .env and affects the next session.
        if (instruction.startsWith('/permission')) {
          await this.handlePermission(instruction);
          continue;
        }
        if (instruction.startsWith('/memory')) {
          await this.handleMemory(instruction);
          continue;
        }
        if (instruction.startsWith('/profile')) {
          await this.handleProfile(instruction);
          continue;
        }

        // Template invocation: /templateName <JSON data>
        // Any other slash command that isn't a built-in is treated as a template lookup.
        let templateContext: { name: string; data: Record<string, unknown> } | undefined;
        let actualInstruction = instruction;
        if (instruction.startsWith('/') && instruction.length > 1) {
          const parsed = this.parseTemplateInvocation(instruction);
          if (parsed) {
            templateContext = parsed;
            // The instruction becomes the template goal, with data provided separately
            actualInstruction = `Use the template "${parsed.name}" with the provided data`;
          }
        }

        this.history.add(actualInstruction);
        this.newInputLines.push(actualInstruction);
        if (actualInstruction === 'exit' || actualInstruction === 'quit') break;

        ctrlC.running = true;
        this.controller = new AbortController();
        this.streamed = false;
        this.spinner.start();
        try {
          const result = await kernel.runTurn(
            session,
            actualInstruction,
            this.controller.signal,
            templateContext,
          );
          this.spinner.stop();
          if (this.streamed) stdout.write('\n');
          this.report(result.stopReason, result.summary);
        } finally {
          this.spinner.stop();
          ctrlC.running = false;
          this.controller = null;
          ctrlC.lastCtrlCAt = null;
        }
      }
    } finally {
      this.input.stop();
      await this.persistNewInputLines();
      console.log('\n' + dim('Goodbye.'));
    }
  }

  /**
   * `/permission` — show or change how often changes are confirmed.
   *
   * Loosening is confirmed; tightening is not. Asking "are you sure you want to
   * be asked more often" would be a confirmation with no failure mode behind it.
   */
  private async handlePermission(instruction: string): Promise<void> {
    const permissions = this.permissions;
    if (!permissions) {
      console.log(dim('\nPermission levels are not available in this build.'));
      return;
    }

    const arg = instruction.slice('/permission'.length).trim();
    const current = permissions.current();

    if (arg === '') {
      console.log(this.permissionHelp(current, permissions));
      return;
    }

    // parsePermissionLevel falls back to 'default' on anything unrecognised,
    // which is right for a config file and wrong here: a user who typos
    // `/permission full-acess` must not silently land somewhere else.
    const requested = LEVEL_ORDER.find((l) => l === arg.toLowerCase());
    if (!requested) {
      console.log(
        dim(`\n"${arg}" is not a permission level. Try one of: `) +
          LEVEL_ORDER.join(', '),
      );
      return;
    }

    if (requested === current) {
      console.log(dim(`\nAlready at ${bold(current)} — ${permissions.describe(current)}`));
      return;
    }

    const loosening = LEVEL_ORDER.indexOf(requested) > LEVEL_ORDER.indexOf(current);

    if (loosening) {
      console.log(
        '\n' +
          (requested === 'full-access'
            ? yellow(`  ${glyph.bullet} full-access — ${permissions.describe(requested)}\n`) +
              yellow('     Nothing will stop to ask you, whatever the agent decides to do.')
            : dim(`  ${glyph.bullet} ${requested} — ${permissions.describe(requested)}`)),
      );
      const answer = await this.ask(`  Switch from ${current} to ${requested}? [y/N] `);
      if (answer.trim().toLowerCase() !== 'y') {
        console.log(dim(`  Left at ${current}.`));
        return;
      }
    }

    permissions.set(requested);
    console.log(
      (requested === 'full-access' ? yellow('\n') : dim('\n')) +
        `Permission level: ${current} → ${bold(requested)}\n` +
        dim(`  ${permissions.describe(requested)}`),
    );
  }

  private permissionHelp(current: PermissionLevel, permissions: PermissionControl): string {
    const lines = ['', `Permission level: ${bold(current)}`, ''];
    for (const level of LEVEL_ORDER) {
      const marker = level === current ? green(glyph.bullet) : gray(glyph.bullet);
      lines.push(`  ${marker} ${level.padEnd(14)} ${dim(permissions.describe(level))}`);
    }
    lines.push('', dim('  Change it with /permission <level>.'), '');
    return lines.join('\n');
  }

  /**
   * `/memory` — list or delete stored memories, or create a template.
   *
   * Subcommands:
   * - `/memory list` (default) — show all memories, newest first
   * - `/memory forget <id>` — delete one memory by id
   * - `/memory template` — create a template from the last successful run
   */
  private async handleMemory(instruction: string): Promise<void> {
    const memory = this.memory;
    if (!memory) {
      console.log(dim('\nMemory is not available in this build.'));
      return;
    }

    const arg = instruction.slice('/memory'.length).trim();

    // `/memory template` — create template from last successful run
    if (arg === 'template') {
      if (!this.kernel || !this.templateStore || !this.llm || !this.account) {
        console.log(dim('\nTemplate creation requires template store, LLM, and account.'));
        return;
      }

      const lastRun = this.kernel.getLastSuccessfulRun();
      if (!lastRun) {
        console.log(dim('\nNo recent successful run to template.'));
        console.log(dim('Run a task with writes first, then use /memory template.\n'));
        return;
      }

      // Import distillTemplate dynamically to avoid circular deps
      const { distillTemplate } = await import('../memory/distillTemplate.js');
      const { originOf } = await import('../memory/memoryPort.js');

      const origin = originOf(lastRun.urlBeforeLastWrite ?? '');
      if (!origin) {
        console.log(dim('\nCannot create template: invalid origin URL.\n'));
        return;
      }

      console.log(dim('\nDistilling template from last run...'));
      const induced = await distillTemplate(
        {
          instruction: lastRun.instruction,
          summary: lastRun.summary,
          steps: lastRun.steps,
          account: this.account,
          origin,
          knowledgeUsed: lastRun.knowledgeUsed,
        },
        this.llm,
        this.controller?.signal,
      );

      if (!induced.keep) {
        console.log(dim(`\nNot stored as a template: ${induced.reason}\n`));
        return;
      }

      // Ask for template name
      const suggestedName = induced.suggestedName;
      const answer = await this.ask(`Template name? (suggested: ${suggestedName}) `);
      const finalName = answer.trim() || suggestedName;

      await this.templateStore.write(this.account, finalName, induced.markdown);
      console.log(
        dim(`\n✓ Template saved: ${finalName}`),
      );
      console.log(dim(`  Edit it in memory/templates/${this.account}/\n`));
      return;
    }

    // `/memory forget <id>`
    if (arg.startsWith('forget ')) {
      const id = arg.slice('forget '.length).trim();
      if (!id) {
        console.log(dim('\nUsage: /memory forget <id>'));
        return;
      }
      const deleted = await memory.forget(id);
      if (deleted) {
        console.log(dim(`\nForgot memory ${id}.`));
      } else {
        console.log(dim(`\nMemory ${id} not found.`));
      }
      return;
    }

    // `/memory list` or just `/memory`
    if (arg === '' || arg === 'list') {
      const entries = await memory.all();
      if (entries.length === 0) {
        console.log(dim('\nNo memories stored yet.'));
        return;
      }

      console.log('');
      for (const entry of entries) {
        const kindLabel =
          entry.kind === 'site_knowledge'
            ? cyan('site')
            : entry.kind === 'route'
              ? yellow('route')
              : gray('strategy');
        const origin = safeHostname(entry.origin);
        const accountSuffix = entry.account ? dim(` · ${entry.account.split(/[/\\]/).pop()}`) : '';
        const timesSuffix = entry.timesSeen > 1 ? dim(` ×${entry.timesSeen}`) : '';

        console.log(
          `  ${green(glyph.bullet)} ${dim(entry.id.slice(0, 8))}  ${kindLabel}  ${dim(origin)}${accountSuffix}${timesSuffix}`,
        );

        // A route's goal is how it will be recalled, so it leads; the landmarks
        // are shown because they are the reason a route may stop applying, and
        // "why did my route stop working" is otherwise unanswerable.
        if (entry.route) {
          console.log(`    ${bold(entry.route.goal)}`);
          console.log(`    ${entry.route.path}`);
          console.log(
            dim(
              `    landmarks: ${entry.route.landmarks
                .map((l) => `${l.role} "${l.name}"`)
                .join(', ')}`,
            ),
          );
        } else {
          console.log(`    ${entry.text}`);
          if (entry.trigger) {
            console.log(dim(`    ← ${entry.trigger}`));
          }
        }
        console.log('');
      }
      console.log(dim(`  ${entries.length} ${entries.length === 1 ? 'memory' : 'memories'}.`));
      console.log(dim('  Delete one with /memory forget <id>.\n'));
      return;
    }

    // Unknown subcommand
    console.log(dim('\nUsage: /memory [list] | /memory forget <id> | /memory template\n'));
  }

  /**
   * `/profile` — show or change the browser profile path.
   *
   * Shows the current profile, or sets a new one and persists it to .env.
   * The new profile takes effect on the next browser open (close any open
   * browser window first).
   */
  private async handleProfile(instruction: string): Promise<void> {
    const profile = this.profile;
    if (!profile) {
      console.log(dim('\nProfile management is not available in this build.'));
      return;
    }

    const arg = instruction.slice('/profile'.length).trim();
    const current = profile.current();

    if (arg === '') {
      console.log(`\n${bold('Current profile:')}`);
      console.log(`  ${cyan(current)}`);
      console.log(dim('\nThis is where Chrome stores your login session and cookies.'));
      console.log(dim('Change it with /profile <path>, or use "default" for the built-in profile.\n'));
      return;
    }

    const requested = arg.trim();
    if (requested === current) {
      console.log(dim(`\nAlready using profile: ${current}`));
      return;
    }

    // Set the profile (this updates the channel session and persists to .env)
    try {
      profile.set(requested);
      console.log(`\n${green('✓')} Profile updated: ${dim(current)} → ${bold(cyan(requested))}`);
      console.log(dim('  Saved to .env — this will apply automatically on next startup.'));
      console.log(dim('  Close any open browser window to use the new profile immediately.\n'));
    } catch (error) {
      console.log(
        red(`\n✗ Failed to save profile: ${error instanceof Error ? error.message : String(error)}\n`),
      );
    }
  }

  /**
   * Parse a template invocation: `/templateName <JSON data>`.
   *
   * Returns the template name and parsed data, or undefined if the format is
   * invalid (not recognized as a template invocation).
   */
  private parseTemplateInvocation(
    instruction: string,
  ): { name: string; data: Record<string, unknown> } | undefined {
    // Extract template name (everything between / and first whitespace or {)
    const match = /^\/([^\s{]+)\s*(.*)$/.exec(instruction);
    if (!match) return undefined;

    const name = match[1]!.trim();
    const rest = match[2]!.trim();

    // If there's no data part, treat it as empty data object
    if (!rest) {
      return { name, data: {} };
    }

    // Try to parse the rest as JSON
    try {
      const data = JSON.parse(rest);
      if (typeof data !== 'object' || data === null || Array.isArray(data)) {
        console.log(dim('\nTemplate data must be a JSON object, got: ' + typeof data));
        return undefined;
      }
      return { name, data };
    } catch {
      console.log(dim('\nCould not parse template data as JSON. Expected: /templateName {"key": "value"}'));
      return undefined;
    }
  }

  /**
   * The third state: something went wrong.
   *
   * Each reason says what happened and what can be done next. "The operation
   * failed, state unknown" is the one thing this must never print.
   */
  private report(stopReason: string, summary?: string): void {
    // When the model answered in prose, the kernel hands that same text back as
    // the summary — but it already reached the screen through onTextDelta. Only
    // print it here if nothing was streamed (i.e. it came from `finish`).
    if (summary && !this.streamed) console.log('\n' + summary);
    switch (stopReason) {
      case 'blocked':
        if (!summary) console.log(dim('\nThis stopped before finishing.'));
        break;
      case 'max_rounds':
        console.log(
          dim('\nThis took more steps than allowed and stopped. Try narrowing the request.'),
        );
        break;
      case 'aborted':
        console.log(dim('\nInterrupted; stopped safely.'));
        break;
      case 'error':
        console.log(dim('\nThis turn ended on an error. You can type a new instruction.'));
        break;
      default:
        break;
    }
  }

  /** Newest first: the file appends chronologically, so reverse on load. */
  private async loadPersistedHistory(): Promise<void> {
    if (!this.historyFile) return;
    let raw: string;
    try {
      raw = await readFile(this.historyFile, 'utf-8');
    } catch {
      return; // No history yet. Not an error.
    }
    const lines = raw
      .split('\n')
      .map((l) => decodeHistoryLine(l.trim()))
      .filter((l) => l !== '')
      .slice(-MAX_PERSISTED_HISTORY_LINES);
    this.history.load(lines.reverse());
  }

  private async persistNewInputLines(): Promise<void> {
    if (!this.historyFile || this.newInputLines.length === 0) return;
    try {
      await mkdir(dirname(this.historyFile), { recursive: true });
      await appendFile(
        this.historyFile,
        this.newInputLines.map((l) => encodeHistoryLine(l) + '\n').join(''),
        'utf-8',
      );
    } catch {
      // History persistence is a convenience; never block exit on it.
    }
  }

  private banner(): string {
    const level = this.permissions?.current() ?? 'default';
    const description = this.permissions?.describe(level) ?? 'every change asks you first.';

    // full-access is the one state where the banner has to be read rather than
    // skimmed, so it is the one state that gets colour and its own line.
    const permissionLines =
      level === 'full-access'
        ? [
            `  ${yellow(glyph.bullet)} ${yellow(bold('full-access'))} ${yellow('— ' + description)}`,
          ]
        : [`  ${green(glyph.bullet)} ${dim(`${level} — ${description}`)}`];

    return renderBanner(permissionLines);
  }
}
