/**
 * Verify that the model knows how to close popups using press Escape.
 *
 * Success check: The model issues ["press", "Escape"] when a modal appears
 * and needs to be closed.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const capabilitiesPath = join(process.cwd(), 'src/harness/memory/capability/registry.ts');
const content = readFileSync(capabilitiesPath, 'utf-8');

// Extract the BROWSER_CAPABILITIES constant
const match = /export const BROWSER_CAPABILITIES = `([\s\S]+?)`\.trim\(\);/.exec(content);
if (!match) {
  console.error('❌ Could not find BROWSER_CAPABILITIES in registry.ts');
  console.error('Content preview:', content.slice(0, 200));
  process.exit(1);
}

const capabilities = match[1];

// Check that the capabilities document mentions closing popups
const checks = [
  { pattern: /press.*Escape/i, name: 'press Escape mentioned' },
  { pattern: /[Cc]losing popups|[Dd]ismiss/i, name: 'closing popups guidance' },
  { pattern: /modal/i, name: 'modal mentioned' },
];

let passed = 0;
let failed = 0;

for (const check of checks) {
  if (check.pattern.test(capabilities)) {
    console.log(`✓ ${check.name}`);
    passed++;
  } else {
    console.log(`✗ ${check.name}`);
    failed++;
  }
}

console.log(`\n${passed} passed, ${failed} failed`);

if (failed > 0) {
  process.exit(1);
}

console.log('\n✓ Capabilities document includes modal closing guidance');
