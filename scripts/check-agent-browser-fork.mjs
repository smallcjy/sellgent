import { existsSync, readFileSync } from 'node:fs';
import { binaryPath, buildMetadataPath, cargoVersion, currentCommit, expectedForkUrl, git, requireForkSource } from './agent-browser-fork.mjs';

requireForkSource();
const origin = git(['remote', 'get-url', 'origin']);
if (origin !== expectedForkUrl) {
  throw new Error('agent-browser fork origin does not match the approved Sellgent fork');
}
const upstream = git(['remote', 'get-url', 'upstream']);
if (upstream !== 'git@github.com:vercel-labs/agent-browser.git') {
  throw new Error('agent-browser fork upstream remote is not configured');
}
if (!existsSync(binaryPath) || !existsSync(buildMetadataPath)) {
  throw new Error('agent-browser fork binary or build metadata is missing; run npm run build:agent-browser-fork');
}
const metadata = JSON.parse(readFileSync(buildMetadataPath, 'utf8'));
if (metadata.commit !== currentCommit() || metadata.version !== cargoVersion()) {
  throw new Error('agent-browser fork binary build metadata does not match the checked-out submodule commit and version');
}
console.log(`Verified agent-browser fork ${metadata.version} at ${metadata.commit}.`);
