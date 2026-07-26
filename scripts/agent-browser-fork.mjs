import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const forkDir = join(rootDir, 'vendor', 'agent-browser');
export const cargoManifest = join(forkDir, 'cli', 'Cargo.toml');
export const targetDir = join(forkDir, 'target');
export const binaryName = process.platform === 'win32' ? 'agent-browser.exe' : 'agent-browser';
export const binaryPath = join(targetDir, 'release', binaryName);
export const buildMetadataPath = `${binaryPath}.sellgent-build.json`;
export const expectedForkUrl = 'git@github.com:smallcjy/sellgent-agent-browser.git';
export const expectedUpstreamUrl = 'git@github.com:vercel-labs/agent-browser.git';

export function requireForkSource() {
  if (!existsSync(cargoManifest)) {
    throw new Error('agent-browser fork submodule is unavailable; run git submodule update --init --recursive');
  }
}

export function git(args, options = {}) {
  return execFileSync('git', ['-C', forkDir, ...args], { encoding: 'utf8', ...options }).trim();
}

export function cargoVersion() {
  const source = readFileSync(cargoManifest, 'utf8');
  const version = /^version\s*=\s*"([^"]+)"/m.exec(source)?.[1];
  if (!version) throw new Error('agent-browser fork Cargo package version is unavailable');
  return version;
}

export function currentCommit() {
  return git(['rev-parse', 'HEAD']);
}
