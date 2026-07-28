import { spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';

/**
 * The one channel. It only speaks browser.
 *
 * Two properties matter more than anything else here:
 *
 *  1. **The model's subcommand is an argv array, never a string.** No shell, no
 *     quoting, no concatenation — so there is no construction under which a
 *     browser command becomes some other program. `shell: false` is not a
 *     hardening flag, it is the reason this channel is allowed to exist at all
 *     when the user has handed over a real logged-in account.
 *
 *  2. **Global flags belong to the runtime, never to the model.** The model
 *     supplies `["click", "@e2"]`; the session, the output caps, and every
 *     other global option are prepended here. If the model could reach a
 *     global flag it could point `--session` at another session or widen
 *     `--allowed-domains`, and classifying argv[0] would stop meaning anything.
 *
 * Output comes back verbatim. Callers see what the browser actually said,
 * which is what lets the model observe rather than guess.
 */

export type SpawnFunction = (
  command: string,
  args: string[],
  options?: SpawnOptions,
) => ChildProcess;

export interface ChannelExecOptions {
  /** Session name. Required: an unnamed session would share state across runs. */
  sessionName: string;
  /** Path to the browser CLI binary. */
  binaryPath: string;
  /** Per-command timeout in milliseconds. */
  timeoutMs: number;
  /** Cancels an in-flight command (Ctrl+C during a turn). */
  signal?: AbortSignal;
  /** Ask for a JSON envelope instead of prose. Used by internal probes. */
  json?: boolean;
  /** Truncate page-sourced output at N characters. */
  maxOutput?: number;
  /** Wrap page-sourced output in boundary markers. */
  contentBoundaries?: boolean;
  /** Reuse an existing Chrome profile, so the user's own login carries over. */
  profile?: string;
  /** Load saved auth state (cookies + localStorage) from a JSON file. */
  state?: string;
  /** Show the browser window. Default is headless. */
  headed?: boolean;
  /**
   * Launch flags for Chrome itself, not for the CLI. Sent as one
   * comma-separated `--args` value, which is the form upstream expects.
   */
  chromeArgs?: readonly string[];
  /** Injected for tests. */
  spawnFn?: SpawnFunction;
}

/** What the browser said. Not interpreted, not mapped to a status code. */
export interface ChannelResult {
  /** Process exit code; null when killed by a signal. */
  exitCode: number | null;
  /** Verbatim stdout. */
  stdout: string;
  /** Verbatim stderr. */
  stderr: string;
}

export class ChannelAbortError extends Error {
  constructor() {
    super('The browser command was cancelled.');
    this.name = 'ChannelAbortError';
  }
}

/**
 * Run one browser subcommand.
 *
 * `argv` is the model's subcommand: verb first, then its own arguments. It is
 * passed through untouched — classification happens before this function is
 * reached, not inside it. Keeping the decision out of here means there is
 * exactly one place that decides what may run, instead of two that can drift.
 */
export function execChannel(
  argv: readonly string[],
  options: ChannelExecOptions,
): Promise<ChannelResult> {
  if (!options.sessionName.trim()) {
    throw new Error('A browser session name is required.');
  }
  if (argv.length === 0) {
    throw new Error('A browser command is required.');
  }
  if (options.signal?.aborted) throw new ChannelAbortError();

  const spawnFn = options.spawnFn ?? (spawn as SpawnFunction);
  const args = [...globalArgs(options), ...argv];

  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    const child = spawnFn(options.binaryPath, args, {
      shell: false, // Never a shell. See the note at the top of this file.
      timeout: options.timeoutMs,
    });

    const settle = (finish: () => void): void => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener('abort', onAbort);
      finish();
    };
    const onAbort = (): void => {
      child.kill();
      settle(() => reject(new ChannelAbortError()));
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    // A non-zero exit is a fact about the page, not an exception. The model
    // needs to read it to decide what to do next, so it resolves like any
    // other outcome; only cancellation and spawn failure reject.
    child.on('exit', (code: number | null) =>
      settle(() => resolve({ exitCode: code, stdout, stderr })),
    );
    child.on('error', (error: Error) =>
      settle(() =>
        reject(new Error(`The browser command could not start: ${error.message}`)),
      ),
    );
  });
}

/** Global flags, assembled by the runtime. The model never contributes here. */
function globalArgs(options: ChannelExecOptions): string[] {
  const args = ['--session', options.sessionName];
  if (options.json) args.push('--json');
  if (options.contentBoundaries) args.push('--content-boundaries');
  if (options.maxOutput != null) args.push('--max-output', String(options.maxOutput));
  if (options.profile) args.push('--profile', options.profile);
  if (options.state) args.push('--state', options.state);
  if (options.headed) args.push('--headed');
  if (options.chromeArgs?.length) args.push('--args', options.chromeArgs.join(','));
  return args;
}
