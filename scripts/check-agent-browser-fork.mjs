import { existsSync, readFileSync } from 'node:fs';
import { binaryPath, buildMetadataPath, cargoVersion, currentCommit, expectedForkUrl, expectedUpstreamUrl, git, requireForkSource } from './agent-browser-fork.mjs';

function optionalRemoteUrl(name) {
  try {
    return git(['remote', 'get-url', name], { stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return undefined;
  }
}

requireForkSource();
const origin = git(['remote', 'get-url', 'origin']);
if (origin !== expectedForkUrl) {
  throw new Error('agent-browser fork origin does not match the approved Sellgent fork');
}
const upstream = optionalRemoteUrl('upstream');
if (upstream !== undefined && upstream !== expectedUpstreamUrl) {
  throw new Error('agent-browser fork upstream remote does not match the official agent-browser repository');
}
if (!existsSync(binaryPath) || !existsSync(buildMetadataPath)) {
  throw new Error('agent-browser fork binary or build metadata is missing; run npm run build:agent-browser-fork');
}
const metadata = JSON.parse(readFileSync(buildMetadataPath, 'utf8'));
if (metadata.commit !== currentCommit() || metadata.version !== cargoVersion()) {
  throw new Error('agent-browser fork binary build metadata does not match the checked-out submodule commit and version');
}
console.log(`Verified agent-browser fork ${metadata.version} at ${metadata.commit}.`);
