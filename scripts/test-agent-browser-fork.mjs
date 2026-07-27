import { execFileSync } from 'node:child_process';
import { cargoManifest, forkDir, requireForkSource, targetDir } from './agent-browser-fork.mjs';

requireForkSource();
const cargoArgs = ['test', '--manifest-path', cargoManifest, '--target-dir', targetDir];
if (process.platform === 'win32') {
  cargoArgs.push('--', '--test-threads=1');
}
execFileSync('cargo', cargoArgs, { cwd: forkDir, stdio: 'inherit' });
