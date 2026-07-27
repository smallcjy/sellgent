import { stdout } from 'node:process';
import { readFile, appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Session } from '../agent/history.js';
import type { Kernel, KernelUI } from '../kernel/loop.js';
import { resolveCtrlCAction, type CtrlCState } from '../agent/interrupt.js';
import { bold, dim, cyan, green, gray, glyph } from './style.js';
import { Spinner } from './spinner.js';
import { RawInput } from './rawInput.js';
import { InputHistory } from './lineEditor.js';

/**
 * The terminal surface: one conversation, nothing else.
 *
 * Salvaged from the old CLI: raw-mode line editing, cross-restart history, and
 * the Ctrl-C semantics (interrupt a running turn; press again while idle to
 * exit). Left behind: the whole command surface — prefix string matching for
 * `undo`, `sessions ...`, `workspace ...`. Those were an interface the product
 * no longer has. One entrance means one entrance.
 */

/** How many history lines to recall, so the file cannot slow startup forever. */
const MAX_PERSISTED_HISTORY_LINES = 100;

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
   * @param exitWindowMs Double-press window for Ctrl-C to exit, in ms.
   * @param historyFile Optional. Stores only the raw instruction text the user
   *   typed — no model output, no browser results, no credentials. The path
   *   must be gitignored.
   */
  constructor(
    private readonly exitWindowMs: number = 1000,
    private readonly historyFile?: string,
  ) {}

  /**
   * The default state: one line of progress.
   *
   * Detail is available in the audit log rather than on screen. Someone
   * watching a task run wants to know it is moving, not to read a snapshot.
   */
  buildUI(): KernelUI {
    return {
      onTextDelta: (delta) => {
        if (!this.streamed) {
          this.spinner.stop();
          stdout.write('\n' + bold(cyan('Assistant')) + dim(' › '));
          this.streamed = true;
        }
        stdout.write(delta);
      },
      onProgress: (purpose, command) => {
        this.spinner.stop();
        console.log(`\n${green(glyph.toolCall)} ${purpose}${dim(`  ${command[0]}`)}`);
        this.spinner.start('Working');
      },
      onNotice: (message) => {
        this.spinner.stop();
        console.log(dim(`\n${message}`));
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

  async start(kernel: Kernel, session: Session): Promise<void> {
    await this.loadPersistedHistory();
    console.log(this.banner());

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
        this.history.add(instruction);
        this.newInputLines.push(instruction);
        if (instruction === 'exit' || instruction === 'quit') break;

        ctrlC.running = true;
        this.controller = new AbortController();
        this.streamed = false;
        this.spinner.start();
        try {
          const result = await kernel.runTurn(
            session,
            instruction,
            this.controller.signal,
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
   * The third state: something went wrong.
   *
   * Each reason says what happened and what can be done next. "The operation
   * failed, state unknown" is the one thing this must never print.
   */
  private report(stopReason: string, summary?: string): void {
    if (summary) console.log('\n' + summary);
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
      .map((l) => l.trim())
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
        this.newInputLines.map((l) => l + '\n').join(''),
        'utf-8',
      );
    } catch {
      // History persistence is a convenience; never block exit on it.
    }
  }

  private banner(): string {
    return [
      '',
      bold(cyan('sellgent')),
      '',
      `  ${gray(glyph.bullet)} ${dim('Say what you want in plain language. It will look at the page first.')}`,
      `  ${gray(glyph.bullet)} ${dim('Anything that changes something asks you first.')}`,
      '',
      dim(`  ${glyph.prompt} Ctrl+C interrupts a running task; press again while idle to exit.`),
      dim(`  ${glyph.prompt} Type exit / quit to leave.`),
      '',
    ].join('\n');
  }
}
