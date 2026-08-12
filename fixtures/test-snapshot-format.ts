#!/usr/bin/env tsx
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Channel } from '../src/harness/channel/channel.js';
import { resolveBrowserBinary } from '../src/harness/channel/binary.js';

const PAGE = pathToFileURL(join(process.cwd(), 'fixtures/pages/modal-dropdown.html')).href;

const channel = new Channel({
  binaryPath: resolveBrowserBinary().path,
  sessionName: `test-${randomUUID().slice(0, 8)}`,
  timeoutMs: 30_000,
  maxOutput: 60_000,
});

try {
  await channel.read(['open', PAGE]);
  const outcome = await channel.probe(['snapshot', '-i']);
  if (outcome.kind === 'ran') {
    const lines = outcome.result.stdout.split('\n');
    console.log(`Total lines: ${lines.length}`);
    console.log('\nFirst 30 lines:');
    for (let i = 0; i < Math.min(30, lines.length); i++) {
      console.log(`[${i}] ${lines[i]}`);
    }
  }
} finally {
  await channel.close();
}
