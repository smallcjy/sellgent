import { spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { locateChrome } from './chromeLocator.js';
import type { BrowserEndpoint } from '../platform/browserDriver.js';

export interface OwnedChrome {
  instanceId: string;
  process: ChildProcess;
  pid: number;
  profileDir: string;
  endpoint: BrowserEndpoint;
}

export interface ChromeLauncherConfig {
  chromePath?: string;
  startupTimeoutMs?: number;
  cleanupTimeoutMs?: number;
}

export interface ChromeLauncherDependencies {
  locateChrome?: typeof locateChrome;
  mkdtemp?: typeof mkdtemp;
  readFile?: (path: string) => Promise<string>;
  remove?: typeof rm;
  spawn?: (command: string, args: string[], options?: SpawnOptions) => ChildProcess;
  now?: () => number;
  wait?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
}

export class ChromeLaunchError extends Error {}

/** Launches a visible owned Chrome instance and proves its random CDP endpoint. */
export async function launchVisibleChrome(
  config: ChromeLauncherConfig = {},
  signal?: AbortSignal,
  dependencies: ChromeLauncherDependencies = {},
): Promise<OwnedChrome> {
  const locate = dependencies.locateChrome ?? locateChrome;
  const makeTemp = dependencies.mkdtemp ?? mkdtemp;
  const childSpawn = dependencies.spawn ?? spawn;
  const chromePath = await locate(config.chromePath);
  throwIfAborted(signal);
  const profileDir = await makeTemp(join(tmpdir(), 'sellgent-chrome-'));
  let child: ChildProcess | undefined;
  try {
    child = childSpawn(chromePath, [
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      'about:blank',
    ], { detached: false, windowsHide: false, stdio: 'ignore' });
    if (!child.pid) throw new ChromeLaunchError('Chrome did not provide a process ID');
    const endpoint = await waitForDevToolsActivePort(profileDir, child, config.startupTimeoutMs ?? 15_000, signal, dependencies);
    return { instanceId: randomUUID(), process: child, pid: child.pid, profileDir, endpoint };
  } catch (error) {
    try {
      if (child && await terminateChrome(child, config.cleanupTimeoutMs ?? 5_000)) {
        await removeProfile(profileDir, dependencies);
      }
    } catch {
      // Startup errors take precedence over best-effort cleanup failures.
    }
    throw error;
  }
}

export async function waitForDevToolsActivePort(
  profileDir: string,
  child: ChildProcess,
  timeoutMs: number,
  signal?: AbortSignal,
  dependencies: ChromeLauncherDependencies = {},
): Promise<BrowserEndpoint> {
  const read = dependencies.readFile ?? ((path: string) => readFile(path, 'utf8'));
  const now = dependencies.now ?? Date.now;
  const wait = dependencies.wait ?? defaultWait;
  const deadline = now() + timeoutMs;
  const exit = new Promise<never>((_, reject) => child.once('exit', () => reject(new ChromeLaunchError('Chrome exited before DevTools became ready'))));
  while (now() < deadline) {
    throwIfAborted(signal);
    try {
      const content = await Promise.race([read(join(profileDir, 'DevToolsActivePort')), exit]);
      const [portLine, browserPath] = content.split(/\r?\n/);
      const port = Number(portLine);
      if (Number.isInteger(port) && port > 0 && browserPath?.startsWith('/')) return { port, browserPath };
      throw new ChromeLaunchError('DevToolsActivePort contained an invalid endpoint');
    } catch (error) {
      if (error instanceof ChromeLaunchError) throw error;
      await Promise.race([wait(50, signal), exit]);
    }
  }
  throw new ChromeLaunchError('Timed out waiting for Chrome DevTools endpoint');
}

/** Cleanup only a process originally returned by launchVisibleChrome. */
export async function cleanupOwnedChrome(
  owned: OwnedChrome,
  config: ChromeLauncherConfig = {},
  dependencies: ChromeLauncherDependencies = {},
): Promise<void> {
  if (owned.process.pid !== owned.pid) return;
  const remove = dependencies.remove ?? rm;
  if (await terminateChrome(owned.process, config.cleanupTimeoutMs ?? 5_000)) {
    await remove(owned.profileDir, { recursive: true, force: true });
  }
}

async function removeProfile(profileDir: string, dependencies: ChromeLauncherDependencies): Promise<void> {
  await (dependencies.remove ?? rm)(profileDir, { recursive: true, force: true });
}

async function terminateChrome(
  child: ChildProcess,
  timeoutMs: number,
): Promise<boolean> {
  if (child.exitCode !== null) return true;
  child.kill();
  if (await waitForExit(child, timeoutMs)) return true;
  child.kill('SIGKILL');
  return waitForExit(child, timeoutMs);
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

function defaultWait(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, milliseconds);
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new ChromeLaunchError('Chrome launch aborted')); }, { once: true });
  });
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ChromeLaunchError('Chrome launch aborted');
}
