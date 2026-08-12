import { stdout } from 'node:process';
import { readFile, appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { Session } from '../harness/session/session.js';
import type { Kernel, KernelUI } from '../harness/kernel/loop.js';
import { systemPrompt } from '../harness/kernel/prompt.js';
import type { PermissionLevel } from '../runtime/config/config.js';
import { resolveCtrlCAction, type CtrlCState } from '../runtime/interrupt.js';
import { bold, dim, cyan, green, gray, yellow, red, glyph } from './style.js';
import { renderBanner } from './banner.js';
import { Spinner } from './spinner.js';
import { RawInput } from './rawInput.js';
import { InputHistory } from './lineEditor.js';
import type { MemoryStore } from '../harness/memory/storage/memoryStore.js';
import type { TemplateStore } from '../harness/memory/knowledge/templateStore.js';
import type { SessionStore } from '../harness/session/sessionStore.js';
import type { LlmClient } from '../runtime/llm/client.js';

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
  /**
   * Whether the cursor is currently sitting at the end of a streamed text line.
   *
   * Distinct from `streamed`, which is true for the rest of the turn once any
   * prose has arrived. A turn is not one text block: the model says something,
   * calls a tool, then says something else. The spinner restarts after every
   * tool call, and if the second block's first delta doesn't stop it, the
   * spinner keeps rewriting its progress line over the prose every 80ms —
   * which is how a paragraph can turn into a mix of progress and text.
   *
   * Reset by anything that ends the block (tool call, notice, turn start), so
   * each block stops the spinner and prints its own attribution.
   */
  private inTextBlock = false;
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
   * The live session, set by start(). This is the material `/memory template`
   * distils from: the whole conversation, not the last run.
   */
  private session?: Session;
  /**
   * Session storage, set by start(). Lets `/memory template <id>` reach a
   * session that has already ended — the case where someone taught a workflow,
   * did not save it, and only realised later.
   */
  private sessionStore?: SessionStore;
  /**
   * Context sizing, set by start(). Caps how much of a session is fed to the
   * distiller — the same budget the loop sizes its own view against, so a
   * transcript cannot quietly outgrow the window the answer has to fit in.
   *
   * Defaults are the config defaults, used only if start() is never called
   * with them (test doubles).
   */
  private contextBudget = 120_000;
  private charsPerToken = 4;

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
        // Unconditional, not guarded by the flag below: text and a spinner must
        // never share a line, and `stop()` is a no-op when nothing is running.
        // Structure, not bookkeeping.
        this.spinner.stop();
        if (!this.inTextBlock) {
          this.lastProgressText = null;
          stdout.write('\n' + bold(cyan('Assistant')) + dim(' › '));
          this.inTextBlock = true;
          this.streamed = true;
        }
        stdout.write(delta);
      },
      onProgress: (purpose, command) => {
        this.spinner.stop();
        this.inTextBlock = false;
        this.lastProgressText = null;
        const text = `${purpose}${dim(`  ${command[0]}`)}`;
        // console.log adds a trailing \n, so the spinner starts on the line below.
        console.log(`\n${green(glyph.toolCall)} ${text}`);
        this.lastProgressText = text;
        this.spinner.start('Working', purpose);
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
        this.spinner.start('Thinking', 'Reviewing the latest browser result');
      },
      onNotice: (message, kind = 'info') => {
        this.spinner.stop();
        this.inTextBlock = false;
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

  async start(
    kernel: Kernel,
    session: Session,
    sessionStore?: SessionStore,
    context?: { budget: number; charsPerToken: number },
  ): Promise<void> {
    this.kernel = kernel;
    this.session = session;
    this.sessionStore = sessionStore;
    if (context) {
      this.contextBudget = context.budget;
      this.charsPerToken = context.charsPerToken;
    }
    await this.loadPersistedHistory();
    console.log(this.banner());
    console.log(dim(`  ${glyph.prompt} /resume to continue a saved conversation.\n`));

    const ctrlC: CtrlCState = { running: false, lastCtrlCAt: null };

    // The template in force, kept across turns rather than only the turn that
    // invoked it. A task is not one turn: the user invokes the template, then
    // answers a question, then says "继续" — and under the old per-turn scope
    // every one of those ran with no template at all. `last.jsonl` is what
    // that looks like: the invoking turn correctly quotes the template's three
    // inputs, and the very next turn skips stage 2 entirely, puts the cost
    // where 货值 belongs, and spends twenty-four steps hunting for an "add row"
    // button the template says does not exist.
    //
    // Cleared by `/<name>` for a different template, or by an explicit `/clear`.
    // Not cleared by a turn ending: what ends a turn is the model stopping to
    // ask something, which is the moment the template is most needed next.
    let templateContext: { name: string; data: string } | undefined;
    let activeSession = session;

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
        if (instruction === '/resume') {
          const resumed = await this.resumeSession();
          if (resumed) {
            activeSession = resumed;
            this.session = resumed;
            templateContext = undefined;
          }
          continue;
        }

        // `/clear` — put down the template in force. The only way out other
        // than invoking a different one, and it needs to exist: a template
        // that now outlives its turn would otherwise follow the user into the
        // next, unrelated task with no way to say "not that any more".
        if (instruction === '/clear') {
          if (templateContext) {
            console.log(dim(`\nNo longer using the template "${templateContext.name}".\n`));
            templateContext = undefined;
          } else {
            console.log(dim('\nNo template is in use.\n'));
          }
          continue;
        }

        // Template invocation: /templateName <data in plain language>
        // Any other slash command that isn't a built-in is treated as a template lookup.
        //
        // A leading slash is never a conversational request. It used to fall
        // through to the model when it did not parse as a template, and the
        // failure was silent: a user who typed `/knowledge template` (not a
        // command) had the literal string sent to the agent as an instruction,
        // and lost the teaching session they were trying to save. Anything
        // starting with `/` is now answered by the CLI, right or wrong.
        let actualInstruction = instruction;
        if (instruction.startsWith('/') && instruction.length > 1) {
          const parsed = this.parseTemplateInvocation(instruction);
          const name = parsed?.name ?? instruction.slice(1).split(/\s/)[0]!;

          // No such template — say so, and say what does exist.
          if (!(await this.templateExists(name))) {
            await this.reportUnknownCommand(name);
            continue;
          }
          // The template is real; the invocation is missing its data. Say that
          // instead, so the user adds the data rather than hunting for a
          // missing template. The template in force is left alone: a mistyped
          // invocation should not silently put down the one already running.
          if (!parsed || !parsed.ok) {
            console.log(dim(`\n${parsed?.reason ?? 'Could not read that command.'}\n`));
            continue;
          }

          templateContext = { name: parsed.name, data: parsed.data };
          console.log(dim(`\nUsing the template "${parsed.name}" until /clear.\n`));
          // The instruction becomes the template goal, with data provided separately
          actualInstruction = `Use the template "${parsed.name}" with the provided data`;
        }

        this.history.add(actualInstruction);
        this.newInputLines.push(actualInstruction);
        if (actualInstruction === 'exit' || actualInstruction === 'quit') break;

        ctrlC.running = true;
        this.controller = new AbortController();
        this.streamed = false;
        this.inTextBlock = false;
        this.spinner.start('Thinking', 'Understanding your request');
        try {
          const result = await kernel.runTurn(
            activeSession,
            actualInstruction,
            this.controller.signal,
            templateContext,
          );
          this.spinner.stop();
          // Only a text block leaves the cursor mid-line. After a tool call the
          // spinner has already cleared its line and parked at column 0, so the
          // turn-level `streamed` would add a blank line here for nothing.
          if (this.inTextBlock) stdout.write('\n');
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
   * `/resume` — select one saved conversation and make it the active transcript.
   *
   * Loading through the store also changes its active id, so the next completed
   * turn appends to the selected JSONL file rather than creating a parallel one.
   * The current turn is already persisted before the input box is shown, so an
   * idle-time switch cannot discard completed work.
   */
  private async resumeSession(): Promise<Session | undefined> {
    if (!this.sessionStore) {
      console.log(dim('\nSaved conversations are not available in this build.\n'));
      return undefined;
    }

    const sessions = (await this.sessionStore.list()).filter((session) => session.turnCount > 0);
    if (sessions.length === 0) {
      console.log(dim('\nThere are no saved conversations to resume.\n'));
      return undefined;
    }

    console.log(`\n${bold('Past conversations:')}`);
    for (const [index, saved] of sessions.entries()) {
      const name = saved.name || '(unnamed conversation)';
      const when = formatSessionTime(saved.lastActiveAt);
      console.log(`  ${cyan(String(index + 1))}  ${when}  ${saved.turnCount} turns  ${name}`);
    }

    const answer = (await this.ask('Select a conversation number, or press Enter to cancel: ')).trim();
    if (answer === '') {
      console.log(dim('\nResume cancelled.\n'));
      return undefined;
    }

    const selectedIndex = Number(answer) - 1;
    if (!Number.isInteger(selectedIndex) || selectedIndex < 0 || selectedIndex >= sessions.length) {
      console.log(dim('\nThat is not a conversation in the list.\n'));
      return undefined;
    }

    const selected = sessions[selectedIndex]!;
    const messages = await this.sessionStore.loadById(selected.id);
    if (!messages) {
      console.log(dim('\nThat conversation could not be read. The current conversation is unchanged.\n'));
      return undefined;
    }

    const resumed = Session.restore(systemPrompt(), messages);
    console.log(dim(`\nResumed "${selected.name || 'unnamed conversation'}" (${resumed.turnCount()} turns).\n`));
    return resumed;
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
   * - `/memory template [session-id]` — create a template from a whole session
   * - `/memory sessions` — list sessions that can be templated
   */
  private async handleMemory(instruction: string): Promise<void> {
    const memory = this.memory;
    if (!memory) {
      console.log(dim('\nMemory is not available in this build.'));
      return;
    }

    const arg = instruction.slice('/memory'.length).trim();

    // `/memory sessions` — what `/memory template <id>` can be pointed at
    if (arg === 'sessions') {
      await this.listSessions();
      return;
    }

    // `/memory template [session-id]`
    if (arg === 'template' || arg.startsWith('template ')) {
      await this.createTemplate(arg.slice('template'.length).trim());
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
    console.log(
      dim(
        '\nUsage: /memory [list] | /memory forget <id> | /memory template [session-id] | /memory sessions\n',
      ),
    );
  }

  /**
   * `/memory sessions` — sessions that can be turned into a template.
   *
   * Exists because `/memory template <id>` needs somewhere to get an id. The
   * ids are truncated for typing; `loadSessionById` accepts the prefix.
   */
  private async listSessions(): Promise<void> {
    if (!this.sessionStore) {
      console.log(dim('\nSession history is not available in this build.\n'));
      return;
    }

    const sessions = await this.sessionStore.list();
    if (sessions.length === 0) {
      console.log(dim('\nNo past sessions.\n'));
      return;
    }

    console.log('');
    for (const s of sessions) {
      const when = s.lastActiveAt.slice(0, 16).replace('T', ' ');
      console.log(
        `  ${green(glyph.bullet)} ${dim(s.id.slice(0, 8))}  ${bold(s.name)}  ${dim(`${s.turnCount} turns · ${when}`)}`,
      );
    }
    console.log(dim(`\n  Template one with /memory template <id>.\n`));
  }

  /**
   * `/memory template [session-id]` — turn a teaching session into a template.
   *
   * The material is the whole session, not the last run. Teaching a workflow
   * takes twenty turns; the last run is the last thing typed, which on a real
   * session meant 10 steps out of 124 were kept. The distiller reads the lot
   * and picks out the workflow itself.
   *
   * With an id, an already-finished session is used instead of the live one —
   * the case where someone taught a workflow, did not save it, and only
   * realised afterwards. Nothing live is consulted (the origin comes out of the
   * transcript), so a session whose browser is long gone still works.
   */
  private async createTemplate(sessionId: string): Promise<void> {
    if (!this.templateStore || !this.llm || !this.account) {
      console.log(dim('\nTemplate creation requires template store, LLM, and account.\n'));
      return;
    }

    const messages = await this.messagesToTemplate(sessionId);
    if (!messages) return;

    const { compressTranscript } = await import('../harness/memory/distillation/transcript.js');
    const { distillTemplate } = await import('../harness/memory/distillation/template.js');

    // Half the context budget: the distiller call carries its system prompt as
    // well, and a transcript that filled the window would leave nothing to
    // answer with.
    const compressed = compressTranscript(messages, {
      budget: Math.floor(this.contextBudget / 2),
      charsPerToken: this.charsPerToken,
    });

    if (!compressed.text.trim()) {
      console.log(dim('\nThat session has nothing in it to template.\n'));
      return;
    }
    if (!compressed.origin) {
      console.log(dim('\nCannot tell which site that session worked on, so there is'));
      console.log(dim('nowhere to file the template. Nothing was saved.\n'));
      return;
    }

    const scope =
      compressed.droppedTurns > 0
        ? `${compressed.turnCount} turns (the earliest ${compressed.droppedTurns} did not fit)`
        : `${compressed.turnCount} turns`;
    console.log(dim(`\nReading ${scope} of ${safeHostname(compressed.origin)}…`));

    const induced = await distillTemplate(
      {
        transcript: compressed.text,
        account: this.account,
        origin: compressed.origin,
        knowledgeUsed: compressed.knowledgeUsed,
        capabilitiesUsed: compressed.capabilitiesUsed,
      },
      this.llm,
      this.controller?.signal,
    );

    if (!induced.keep) {
      console.log(dim(`\nNot stored as a template: ${induced.reason}\n`));
      return;
    }

    // What was recognised, before they commit to a name. The template itself is
    // too long to read at a prompt, but the stage list answers the one question
    // that matters here — did the whole lesson make it in, or only the tail?
    if (induced.stages.length > 0) {
      console.log(`\n${bold('Recognised:')}`);
      for (const stage of induced.stages) console.log(`  ${green(glyph.bullet)} ${stage}`);
    }
    if (compressed.knowledgeUsed.length > 0) {
      console.log(dim(`  knowledge: ${compressed.knowledgeUsed.join(', ')}`));
    }
    if (compressed.capabilitiesUsed.length > 0) {
      console.log(dim(`  page capabilities: ${compressed.capabilitiesUsed.join(', ')}`));
    }

    const suggestedName = induced.suggestedName;
    const answer = await this.ask(`Template name? (suggested: ${suggestedName}) `);
    const finalName = answer.trim() || suggestedName;

    await this.templateStore.write(this.account, finalName, induced.markdown);
    console.log(dim(`\n✓ Template saved: ${finalName}`));
    console.log(dim(`  Run it with /${finalName} followed by your data, in plain language`));
    console.log(dim(`  Edit it in memory/templates/, it is plain markdown.\n`));
  }

  /**
   * The messages to distil from: a named past session, or the live one.
   *
   * Returns undefined when it has already explained why there is nothing to
   * work with — the caller just stops.
   */
  private async messagesToTemplate(
    sessionId: string,
  ): Promise<ChatCompletionMessageParam[] | undefined> {
    if (!sessionId) {
      const messages = this.session?.snapshot();
      if (!messages || messages.length === 0) {
        console.log(dim('\nThis session is empty. Teach a task first, then run'));
        console.log(dim('/memory template — or template an earlier session with'));
        console.log(dim('/memory sessions.\n'));
        return undefined;
      }
      return messages;
    }

    if (!this.sessionStore) {
      console.log(dim('\nSession history is not available in this build.\n'));
      return undefined;
    }

    // Prefix match, because `/memory sessions` prints ids truncated to 8 and
    // retyping a full UUID to save a template nobody has seen yet is a tax on
    // the feature. An ambiguous prefix is reported rather than guessed at.
    const all = await this.sessionStore.list();
    const matches = all.filter((s) => s.id.startsWith(sessionId));
    if (matches.length === 0) {
      console.log(dim(`\nNo session starts with "${sessionId}". See /memory sessions.\n`));
      return undefined;
    }
    if (matches.length > 1) {
      console.log(dim(`\n"${sessionId}" matches ${matches.length} sessions. Use more characters.\n`));
      return undefined;
    }

    const messages = await this.sessionStore.loadById(matches[0]!.id);
    if (!messages || messages.length === 0) {
      console.log(dim(`\nSession ${matches[0]!.id.slice(0, 8)} could not be read.\n`));
      return undefined;
    }
    return messages;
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
   * Parse a template invocation: `/templateName <data in plain language>`.
   *
   * Everything after the name is the data, verbatim, and it is never parsed.
   * It used to have to be a JSON object, and that requirement had no way to
   * be met: a template says its fields are 名称 / 成本 / 重量, but nothing
   * tells the user what keys to type or that a list of SKUs is an array of
   * objects. The observed outcome was the user typing the list the way they
   * would say it, getting "not valid JSON", and re-sending it as an ordinary
   * message on the next line — which ran the task with the template absent.
   *
   * A model that can read a page can read "sku列表：1602A 成本4.4元 重量31g".
   * The template body already says which field is which, so the mapping is a
   * job it is equipped for and the user is not.
   *
   * Reports rather than prints, because the two ways this fails need opposite
   * answers and only the caller knows which applies. A name nobody has is
   * "there is no such template, here are yours"; a name that exists with no
   * data at all is "that template is real, it just needs its inputs".
   */
  private parseTemplateInvocation(
    instruction: string,
  ):
    | { ok: true; name: string; data: string }
    | { ok: false; name: string; reason: string }
    | undefined {
    // The name is everything up to the first whitespace; the rest is data.
    const match = /^\/(\S+)\s*([\s\S]*)$/.exec(instruction);
    if (!match) return undefined;

    const name = match[1]!.trim();
    const data = match[2]!.trim();

    // No data at all. Refused here rather than in the loop, because the loop
    // discovers it after the browser has already moved: `last.jsonl` shows a
    // bare invocation costing two scrolls and a snapshot before the model
    // stopped to ask what the SKUs were. Refusing costs a re-typed line.
    if (!data) {
      return {
        ok: false,
        name,
        reason:
          `The template "${name}" needs its data on the same line.\n` +
          `Write it however you would say it, for example:\n` +
          `  /${name} sku列表：1602A 成本4.4元 重量31g；1602B 成本7元 重量37g`,
      };
    }

    return { ok: true, name, data };
  }

  /** Whether a template of this name exists for the current account. */
  private async templateExists(name: string): Promise<boolean> {
    if (!this.templateStore || !this.account) return false;
    return (await this.templateStore.read(this.account, name)) !== undefined;
  }

  /**
   * Answer a slash command that is neither built in nor a stored template.
   *
   * Says what is available rather than only what is wrong: the mistake this
   * exists for was a near miss (`/knowledge template` for `/memory template`),
   * and a near miss is fixed by seeing the real name, not by being told no.
   */
  private async reportUnknownCommand(name: string): Promise<void> {
    console.log(dim(`\nThere is no command or template called "${name}".`));

    const templates =
      this.templateStore && this.account ? await this.templateStore.list(this.account) : [];
    if (templates.length > 0) {
      console.log(dim(`\nYour templates: ${templates.map((t) => `/${t.name}`).join(', ')}`));
      console.log(dim('Run one with /<name> followed by your data, in plain language.'));
    } else {
      console.log(dim('\nYou have no templates yet. Teach a task, then save it'));
      console.log(dim('with /memory template.'));
    }

    console.log(dim('\nCommands: /memory · /permission · /profile · /resume\n'));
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

/** Render a stable, compact timestamp for the conversation picker. */
function formatSessionTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toISOString().slice(0, 16).replace('T', ' ');
}
