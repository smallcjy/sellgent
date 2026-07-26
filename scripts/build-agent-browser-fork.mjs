import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { cargoManifest, binaryPath, buildMetadataPath, cargoVersion, currentCommit, requireForkSource, targetDir } from './agent-browser-fork.mjs';

requireForkSource();
const commit = currentCommit();
const version = cargoVersion();
mkdirSync(targetDir, { recursive: true });
execFileSync('cargo', ['build', '--release', '--manifest-path', cargoManifest, '--target-dir', targetDir], { stdio: 'inherit' });
writeFileSync(buildMetadataPath, `${JSON.stringify({ commit, version }, null, 2)}\n`);
console.log(`Built agent-browser fork ${version} at ${commit}.`);
