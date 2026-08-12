import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Find the browser CLI binary.
 *
 * The published build carries everything the
 * fork was maintained for — profile reuse, CDP attach to a running Chrome,
 * snapshot refs, structural diffing — so the submodule, the three build
 * scripts, and the 104 MB binary at the repo root all stopped paying for
 * themselves. What remains is finding whatever is installed.
 *
 * Resolution order, most explicit first:
 *   1. BROWSER_CLI_PATH — an operator pinning an exact build.
 *   2. The npm global prefix's bundled platform binary, invoked directly.
 *   3. The bare command name, resolved via PATH.
 *
 * Step 2 matters on Windows: the global install is a `.cmd` shim, and spawning
 * a shim without a shell does not work. We spawn without a shell on purpose,
 * so the real `.exe` has to be located instead.
 */

export interface BrowserBinary {
  path: string;
  /** How it was found. Shown at startup so a wrong build is visible. */
  source: 'env' | 'npm-global' | 'path';
}

const COMMAND_NAME = 'agent-browser';

export function resolveBrowserBinary(): BrowserBinary {
  const pinned = process.env.BROWSER_CLI_PATH?.trim();
  if (pinned) {
    if (!existsSync(pinned)) {
      throw new Error(
        `BROWSER_CLI_PATH points at ${pinned}, which does not exist.`,
      );
    }
    return { path: pinned, source: 'env' };
  }

  const bundled = findNpmGlobalBinary();
  if (bundled) return { path: bundled, source: 'npm-global' };

  return { path: COMMAND_NAME, source: 'path' };
}

/**
 * Look for the platform binary inside the globally installed package.
 *
 * The package ships one executable per platform under `bin/`, named for the
 * platform-arch pair. Finding it lets us skip the shell shim entirely.
 */
function findNpmGlobalBinary(): string | null {
  const prefix = npmGlobalPrefix();
  if (!prefix) return null;

  const binDir = join(prefix, 'node_modules', COMMAND_NAME, 'bin');
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const candidate = join(
    binDir,
    `${COMMAND_NAME}-${process.platform}-${process.arch}${suffix}`,
  );
  return existsSync(candidate) ? candidate : null;
}

function npmGlobalPrefix(): string | null {
  // Reading the prefix from npm is slower than guessing at paths, but it is
  // correct across nvm, Volta, and a hand-set prefix. It runs once at startup.
  // A shell is required here: npm is a `.cmd` shim on Windows, and Node refuses
  // to spawn `.cmd` without one. The command is a fixed literal with nothing
  // interpolated, so the shell adds no injection surface. `execSync` rather than
  // `execFileSync` + `shell: true` because the latter warns (DEP0190) about
  // passing an args array to a shell — cosmetic, but it printed every startup.
  try {
    const prefix = execSync('npm prefix --global', {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return prefix || null;
  } catch {
    return null;
  }
}
