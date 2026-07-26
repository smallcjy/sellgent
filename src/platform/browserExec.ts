import { spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type { BrowserResult } from './browser.js';

export type BrowserCommand = 'connect' | 'open' | 'snapshot' | 'tab' | 'get' | 'click' | 'fill' | 'close' | 'highlight_target' | 'clear_highlight';
export type SpawnFunction = (command: string, args: string[], options?: SpawnOptions) => ChildProcess;

export interface BrowserExecOptions {
  sessionName: string;
  timeout?: number;
  signal?: AbortSignal;
  spawnFn?: SpawnFunction;
  globalArgs?: string[];
}

const ALLOWED_COMMANDS = new Set<BrowserCommand>(['connect', 'open', 'snapshot', 'tab', 'get', 'click', 'fill', 'close', 'highlight_target', 'clear_highlight']);
const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const agentBrowserBinary = join(projectRoot, 'vendor', 'agent-browser', 'target', 'release', process.platform === 'win32' ? 'agent-browser.exe' : 'agent-browser');

/** Runs a narrowly allowlisted agent-browser command in a required named session. */
export async function browserExec(
  command: BrowserCommand,
  args: string[],
  options: BrowserExecOptions,
): Promise<BrowserResult> {
  if (!ALLOWED_COMMANDS.has(command)) throw new Error('Browser command is not permitted');
  if (!options.sessionName.trim()) throw new Error('Browser session is required');
  if (options.signal?.aborted) throw abortError();

  const timeout = options.timeout ?? 30_000;
  const spawnFn = options.spawnFn ?? (spawn as SpawnFunction);
  const cmdArgs = ['--json', '--session', options.sessionName, ...(options.globalArgs ?? []), command, ...args];

  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const child = spawnFn(agentBrowserBinary, cmdArgs, { timeout, shell: false });
    const onAbort = () => {
      child.kill();
      settle(() => reject(abortError()));
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => settle(() => {
      if (code !== 0) {
        reject(new Error(`Browser command failed (${code === null ? `signal ${signal ?? 'unknown'}` : `exit ${code}`}): ${sanitizeError(stderr || stdout)}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout) as BrowserResult);
      } catch {
        reject(new Error(`Failed to parse browser output: ${sanitizeError(stdout.slice(0, 200))}`));
      }
    }));
    child.on('error', (error: Error) => settle(() => reject(new Error(`Browser command spawn failed: ${sanitizeError(error.message)}`))));
  });
}

export function sanitizeBrowserError(raw: string): string {
  return sanitizeError(raw);
}

function abortError(): Error {
  return new Error('Browser command aborted');
}

function sanitizeError(raw: string): string {
  return raw
    .replace(/"(?:port|browserPath|ref|value)"\s*:\s*(?:"[^"]*"|\d+|[^,}\]]+)/gi, '<REDACTED FIELD>')
    .replace(/(?:ws|wss|http|https):\/\/[^\s"']+/gi, '<REDACTED ENDPOINT>')
    .replace(/(?:[A-Za-z]:)?[^\s"']*(?:sellgent-chrome|user-data-dir|profile)[^\s"']*/gi, '<REDACTED PROFILE>')
    .replace(/\b(?:token|password|secret|api[_-]?key|authorization|port|browserPath|ref|value)\b\s*(?:=|:)?\s*(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi, '<REDACTED FIELD>')
    .replace(/\bfill\b\s+\S+\s+\S+/gi, 'fill <REDACTED> <REDACTED>')
    .slice(0, 200);
}
