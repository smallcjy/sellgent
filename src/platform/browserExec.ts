// agent-browser CLI shell-out executor (v0.6.0)
import { spawn } from 'child_process';
import type { ChildProcess, SpawnOptions } from 'child_process';
import type { BrowserResult } from './browser.js';

/** Type for spawn function injection (test stub compatible). */
export type SpawnFunction = (command: string, args: string[], options?: SpawnOptions) => ChildProcess;

export interface BrowserExecOptions {
  /** Session name for --session <name> --restore (reuse existing session). */
  sessionName?: string;

  /** Timeout in milliseconds (default 30000ms). */
  timeout?: number;

  /** Run in headless mode (default false, visible browser for user intervention). */
  headless?: boolean;

  /** Browser engine to use (default 'chrome'). */
  engine?: 'chrome' | 'firefox' | 'webkit';

  /** Injection point for testing (stub spawn to avoid real npx execution). */
  spawnFn?: SpawnFunction;
}

/**
 * Execute agent-browser deterministic command via shell-out (npx).
 *
 * Only deterministic commands (open/snapshot/click/fill/eval/close) are allowed.
 * The 'chat' mode is explicitly disallowed (violates design principle 2 "LLM as brain, not hands").
 *
 * @param command - Command name ('open'|'snapshot'|'click'|'fill'|'eval'|'close')
 * @param args - Command arguments (e.g., ['https://example.com'])
 * @param options - Execution options (session/timeout/headless/engine)
 * @returns BrowserResult (success + data / error)
 * @throws Error when JSON parse fails, timeout occurs, or spawn fails
 */
export async function browserExec(
  command: string,
  args: string[],
  options: BrowserExecOptions = {},
): Promise<BrowserResult> {
  const {
    sessionName,
    timeout = 30000,
    headless = false,
    engine = 'chrome',
    spawnFn = spawn as SpawnFunction,
  } = options;

  // Construct npx agent-browser command line (NF-2.1: deterministic commands only, never 'chat')
  const cmdArgs = [
    '-y', // Skip confirmation prompt (CI-friendly)
    'agent-browser@latest', // No version lock, defer to v0.6.4
    '--json', // Structured JSON output (required for parsing)
    '--engine',
    engine,
    ...(headless ? ['--headless'] : []),
    ...(sessionName ? ['--session', sessionName, '--restore'] : []),
    command, // Deterministic command (open/snapshot/click/fill/eval/close)
    ...args,
  ];

  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';

    // Windows: spawn needs shell: true to find .cmd executables like npx.cmd
    const child: ChildProcess = spawnFn('npx', cmdArgs, { timeout, shell: true });

    // Collect stdout/stderr (agent-browser --json outputs to stdout)
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    child.on('close', (code: number | null) => {
      // Timeout or non-zero exit → failure (NF-4.1)
      // Note: code === null means timeout or signal termination
      if (code !== 0) {
        return reject(
          new Error(`Browser command failed (exit ${code}): ${sanitizeError(stderr || stdout)}`),
        );
      }

      // Parse JSON output (NF-4.2)
      try {
        const result = JSON.parse(stdout) as BrowserResult;
        resolve(result);
      } catch (err) {
        // JSON parse failure → throw clear error, don't crash process (NF-4.2)
        reject(new Error(`Failed to parse browser output: ${sanitizeError(stdout.slice(0, 200))}`));
      }
    });

    child.on('error', (err: Error) => {
      // spawn failure (npx not found / permission issue) → throw error
      reject(new Error(`Browser command spawn failed: ${err.message}`));
    });
  });
}

/**
 * Sanitize error output: limit to first 200 chars, filter potential credentials (NF-3.1).
 */
function sanitizeError(raw: string): string {
  return raw.slice(0, 200).replace(/token|password|secret|key/gi, '<REDACTED>');
}
