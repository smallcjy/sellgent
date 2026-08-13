import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { stdout } from 'node:process';
import type { KernelUI } from '../harness/kernel/loop.js';
import { bold, cyan, dim, green, glyph, red, yellow } from './style.js';
import { InputHistory } from './lineEditor.js';
import { RawInput, type ReadResult } from './rawInput.js';
import { Spinner } from './spinner.js';

const MAX_PERSISTED_HISTORY_LINES = 100;

function encodeHistoryLine(line: string): string {
  return line.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
}

function decodeHistoryLine(line: string): string {
  return line.replace(/\\(n|\\)/g, (_, c: string) => (c === 'n' ? '\n' : '\\'));
}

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
 * The terminal-only boundary: raw input, transient progress, confirmations,
 * input history, and the Kernel's user-facing callbacks.
 */
export class TerminalSurface {
  private readonly input = new RawInput();
  private readonly history = new InputHistory();
  private readonly spinner = new Spinner();
  private streamed = false;
  private inTextBlock = false;
  private confirmationSignal: AbortSignal | undefined;
  private newInputLines: string[] = [];
  private lastProgressText: string | null = null;

  constructor(private readonly historyFile?: string) {}

  buildUI(): KernelUI {
    const isTTY = Boolean(stdout.isTTY);
    return {
      onTextDelta: (delta) => {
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
        console.log(`\n${green(glyph.toolCall)} ${text}`);
        this.lastProgressText = text;
        this.spinner.start('Working', purpose);
      },
      onProgressDone: (ok: boolean) => {
        const text = this.lastProgressText;
        this.lastProgressText = null;
        if (!isTTY || text === null) return;
        this.spinner.stop();
        const icon = ok ? green('✓') : red('✗');
        stdout.write(`\x1b[1A\r\x1b[2K${icon} ${text}\n`);
        this.spinner.start('Thinking', 'Reviewing the latest browser result');
      },
      onNotice: (message, kind = 'info') => {
        this.spinner.stop();
        this.inTextBlock = false;
        this.lastProgressText = null;
        console.log(renderNotice(message, kind));
      },
    };
  }

  async open(onCtrlC: () => void): Promise<void> {
    await this.loadPersistedHistory();
    this.input.onCtrlC = onCtrlC;
    this.input.start();
  }

  readInstruction(): Promise<ReadResult> {
    return this.input.readBox(this.history);
  }

  recordInstruction(instruction: string): void {
    this.history.add(instruction);
    this.newInputLines.push(instruction);
  }

  beginTurn(signal: AbortSignal): void {
    this.confirmationSignal = signal;
    this.streamed = false;
    this.inTextBlock = false;
    this.spinner.start('Thinking', 'Understanding your request');
  }

  finishTurn(): boolean {
    this.spinner.stop();
    if (this.inTextBlock) stdout.write('\n');
    return this.streamed;
  }

  endTurn(): void {
    this.spinner.stop();
    this.confirmationSignal = undefined;
  }

  async ask(prompt: string): Promise<string> {
    const res = await this.input.readInline(
      `\n${prompt}`,
      this.confirmationSignal ? { signal: this.confirmationSignal } : {},
    );
    return res.kind === 'line' ? res.value : '';
  }

  stopSpinner(): void {
    this.spinner.stop();
  }

  async close(): Promise<void> {
    this.input.stop();
    await this.persistNewInputLines();
  }

  private async loadPersistedHistory(): Promise<void> {
    if (!this.historyFile) return;
    let raw: string;
    try {
      raw = await readFile(this.historyFile, 'utf-8');
    } catch {
      return;
    }
    const lines = raw
      .split('\n')
      .map((line) => decodeHistoryLine(line.trim()))
      .filter((line) => line !== '')
      .slice(-MAX_PERSISTED_HISTORY_LINES);
    this.history.load(lines.reverse());
  }

  private async persistNewInputLines(): Promise<void> {
    if (!this.historyFile || this.newInputLines.length === 0) return;
    try {
      await mkdir(dirname(this.historyFile), { recursive: true });
      await appendFile(
        this.historyFile,
        this.newInputLines.map((line) => encodeHistoryLine(line) + '\n').join(''),
        'utf-8',
      );
    } catch {
      // History persistence is a convenience; never block exit on it.
    }
  }
}
