import { access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';

export interface ChromeLocatorDependencies {
  exists?(path: string): Promise<boolean>;
  platform?: NodeJS.Platform;
  programFiles?: string;
  programFilesX86?: string;
  localAppData?: string;
}

export class ChromeNotFoundError extends Error {
  constructor() {
    super('Chrome executable was not found');
  }
}

/** Locates an installed desktop Chrome executable without browser-engine fallback. */
export async function locateChrome(
  configuredPath?: string,
  dependencies: ChromeLocatorDependencies = {},
): Promise<string> {
  const exists = dependencies.exists ?? fileExists;
  const platform = dependencies.platform ?? process.platform;
  const candidates = configuredPath ? [configuredPath] : standardPaths(platform, dependencies);
  for (const candidate of candidates) {
    if (await exists(candidate)) return candidate;
  }
  throw new ChromeNotFoundError();
}

function standardPaths(platform: NodeJS.Platform, deps: ChromeLocatorDependencies): string[] {
  if (platform === 'win32') {
    const programFiles = deps.programFiles ?? process.env.ProgramFiles ?? 'C:\\Program Files';
    const programFilesX86 = deps.programFilesX86 ?? process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const localAppData = deps.localAppData ?? process.env.LOCALAPPDATA ?? '';
    return [
      join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ...(localAppData ? [join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []),
    ];
  }
  if (platform === 'darwin') return ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
  return ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/snap/bin/chromium'];
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
