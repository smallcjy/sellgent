/**
 * Systematic capability gap analysis: agent-browser vs sellgent documentation
 *
 * This compares what agent-browser 0.31.1 actually supports against what
 * BROWSER_CAPABILITIES documents, to find blind spots.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const capabilitiesPath = join(process.cwd(), 'src/harness/memory/capability/registry.ts');
const capContent = readFileSync(capabilitiesPath, 'utf-8');
const capMatch = /export const BROWSER_CAPABILITIES = `([\s\S]+?)`\.trim\(\);/.exec(capContent);
if (!capMatch) throw new Error('Cannot find BROWSER_CAPABILITIES');
const capabilities = capMatch[1];

// Read agent-browser help
const helpPath = '/tmp/agent-browser-help.txt';
const helpContent = readFileSync(helpPath, 'utf-8');

interface CapabilityCheck {
  command: string;
  category: string;
  inAgentBrowser: boolean;
  inSellgentDoc: boolean;
  notes: string;
}

const checks: CapabilityCheck[] = [];

// Core navigation & reading (already documented)
checks.push(
  { command: 'open', category: 'navigation', inAgentBrowser: true, inSellgentDoc: true, notes: '✓ Documented' },
  { command: 'back/forward', category: 'navigation', inAgentBrowser: true, inSellgentDoc: true, notes: '✓ Documented' },
  { command: 'reload', category: 'navigation', inAgentBrowser: true, inSellgentDoc: true, notes: '✓ Documented' },
  { command: 'snapshot -i', category: 'reading', inAgentBrowser: true, inSellgentDoc: true, notes: '✓ Documented' },
  { command: 'get text/value/title/url', category: 'reading', inAgentBrowser: true, inSellgentDoc: true, notes: '✓ Documented' },
  { command: 'is visible/enabled/checked', category: 'reading', inAgentBrowser: true, inSellgentDoc: true, notes: '✓ Documented' },
  { command: 'wait', category: 'reading', inAgentBrowser: true, inSellgentDoc: true, notes: '✓ Documented' },
  { command: 'diff snapshot', category: 'reading', inAgentBrowser: true, inSellgentDoc: true, notes: '✓ Documented' },
  { command: 'screenshot', category: 'reading', inAgentBrowser: true, inSellgentDoc: true, notes: '✓ Documented' },
  { command: 'scroll', category: 'navigation', inAgentBrowser: true, inSellgentDoc: true, notes: '✓ Documented' },
  { command: 'hover', category: 'interaction', inAgentBrowser: true, inSellgentDoc: true, notes: '✓ Documented' },
  { command: 'tab list/new/select', category: 'navigation', inAgentBrowser: true, inSellgentDoc: true, notes: '✓ Documented' },
);

// Core writes (already documented)
checks.push(
  { command: 'click', category: 'write', inAgentBrowser: true, inSellgentDoc: true, notes: '✓ Documented' },
  { command: 'fill', category: 'write', inAgentBrowser: true, inSellgentDoc: true, notes: '✓ Documented' },
  { command: 'type', category: 'write', inAgentBrowser: true, inSellgentDoc: true, notes: '✓ Documented' },
  { command: 'press', category: 'write', inAgentBrowser: true, inSellgentDoc: true, notes: '✓ Now documented (press Escape)' },
  { command: 'select', category: 'write', inAgentBrowser: true, inSellgentDoc: true, notes: '✓ Documented' },
  { command: 'check/uncheck', category: 'write', inAgentBrowser: true, inSellgentDoc: true, notes: '✓ Documented' },
  { command: 'upload', category: 'write', inAgentBrowser: true, inSellgentDoc: true, notes: '✓ Documented' },
  { command: 'clear', category: 'write', inAgentBrowser: true, inSellgentDoc: true, notes: '✓ Documented' },
  { command: 'drag', category: 'write', inAgentBrowser: true, inSellgentDoc: true, notes: '✓ Documented' },
  { command: 'tab close', category: 'write', inAgentBrowser: true, inSellgentDoc: true, notes: '✓ Documented' },
);

// GAPS: Commands in agent-browser but NOT documented in sellgent

// 1. Reading commands
checks.push(
  { command: 'read [url]', category: 'reading', inAgentBrowser: true, inSellgentDoc: capabilities.includes('["read"'), notes: capabilities.includes('["read"') ? '✓ Now documented' : '⚠️  Fetch text without opening browser - useful for quick content extraction' },
  { command: 'get html', category: 'reading', inAgentBrowser: true, inSellgentDoc: capabilities.includes('"html"'), notes: capabilities.includes('"html"') ? '✓ Now documented' : '⚠️  Get raw HTML of element - debugging/scraping' },
  { command: 'get attr <name>', category: 'reading', inAgentBrowser: true, inSellgentDoc: capabilities.includes('get attr') || capabilities.includes('get", "attr'), notes: capabilities.includes('get attr') || capabilities.includes('get", "attr') ? '✓ Now documented' : '⚠️  Read arbitrary attributes (data-*, aria-*, etc)' },
  { command: 'get box', category: 'reading', inAgentBrowser: true, inSellgentDoc: capabilities.includes('"box"'), notes: capabilities.includes('"box"') ? '✓ Now documented' : '⚠️  Element position/size - useful for scroll verification' },
  { command: 'get count', category: 'reading', inAgentBrowser: true, inSellgentDoc: capabilities.includes('get count') || capabilities.includes('get", "count'), notes: capabilities.includes('get count') || capabilities.includes('get", "count') ? '✓ Now documented' : '⚠️  Count matching elements - useful for "how many products?"' },
  { command: 'get styles', category: 'reading', inAgentBrowser: true, inSellgentDoc: false, notes: '⚠️  Computed CSS - useful for visibility detection' },
  { command: 'console', category: 'debugging', inAgentBrowser: true, inSellgentDoc: capabilities.includes('["console"]'), notes: capabilities.includes('["console"]') ? '✓ Now documented' : '⚠️  View console logs - critical for debugging JS errors' },
  { command: 'errors', category: 'debugging', inAgentBrowser: true, inSellgentDoc: capabilities.includes('["errors"]'), notes: capabilities.includes('["errors"]') ? '✓ Now documented' : '⚠️  View page errors - critical for debugging' },
);

// 2. Advanced interaction
checks.push(
  { command: 'dblclick', category: 'write', inAgentBrowser: true, inSellgentDoc: capabilities.includes('["dblclick"'), notes: capabilities.includes('["dblclick"') ? '✓ Now documented' : '⚠️  Double-click - some UIs require this' },
  { command: 'focus', category: 'interaction', inAgentBrowser: true, inSellgentDoc: capabilities.includes('["focus"'), notes: capabilities.includes('["focus"') ? '✓ Now documented' : '⚠️  Focus element without clicking - useful for keyboard nav' },
  { command: 'scrollintoview', category: 'navigation', inAgentBrowser: true, inSellgentDoc: capabilities.includes('scrollintoview'), notes: capabilities.includes('scrollintoview') ? '✓ Now documented' : '⚠️  Scroll to element before acting - fixes "not in viewport" errors' },
  { command: 'keyboard type', category: 'write', inAgentBrowser: true, inSellgentDoc: capabilities.includes('["keyboard", "type"'), notes: capabilities.includes('["keyboard", "type"') ? '✓ Now documented' : '⚠️  Type without selector - for non-standard inputs' },
  { command: 'keyboard inserttext', category: 'write', inAgentBrowser: true, inSellgentDoc: capabilities.includes('["keyboard", "inserttext"'), notes: capabilities.includes('["keyboard", "inserttext"') ? '✓ Now documented' : '⚠️  Insert text without key events - faster bulk entry' },
  { command: 'mouse move/down/up', category: 'write', inAgentBrowser: true, inSellgentDoc: capabilities.includes('["mouse", "move"'), notes: capabilities.includes('["mouse", "move"') ? '✓ Now documented' : '⚠️  Direct coordinate clicks - alternative to press Escape for modals' },
  { command: 'mouse wheel', category: 'interaction', inAgentBrowser: true, inSellgentDoc: capabilities.includes('["mouse", "wheel"'), notes: capabilities.includes('["mouse", "wheel"') ? '✓ Now documented' : '⚠️  Scroll with mouse wheel - some UIs only respond to this' },
);

// 3. Advanced reading
checks.push(
  { command: 'find role/text/label', category: 'reading', inAgentBrowser: true, inSellgentDoc: capabilities.includes('["find", "role"'), notes: capabilities.includes('["find", "role"') ? '✓ Now documented' : '⚠️  Find elements by accessibility role/text - more reliable than refs sometimes' },
  { command: 'snapshot -c (compact)', category: 'reading', inAgentBrowser: true, inSellgentDoc: capabilities.includes('"-c"'), notes: capabilities.includes('"-c"') ? '✓ Now documented' : '⚠️  Remove empty elements - cleaner output' },
  { command: 'snapshot -d (depth)', category: 'reading', inAgentBrowser: true, inSellgentDoc: capabilities.includes('"-d"'), notes: capabilities.includes('"-d"') ? '✓ Now documented' : '⚠️  Limit tree depth - reduce token usage' },
  { command: 'snapshot -s (selector)', category: 'reading', inAgentBrowser: true, inSellgentDoc: capabilities.includes('"-s"'), notes: capabilities.includes('"-s"') ? '✓ Now documented' : '⚠️  Scope to CSS selector - focus on one region' },
);

// 4. Media & downloads
checks.push(
  { command: 'pdf', category: 'export', inAgentBrowser: true, inSellgentDoc: false, notes: '⚠️  Save page as PDF - useful for archiving/receipts' },
  { command: 'download', category: 'write', inAgentBrowser: true, inSellgentDoc: capabilities.includes('["download"'), notes: capabilities.includes('["download"') ? '✓ Now documented' : '⚠️  Download file by clicking - for "Export CSV" buttons' },
  { command: 'screenshot --annotate', category: 'debugging', inAgentBrowser: true, inSellgentDoc: false, notes: '⚠️  Annotated screenshot with labels - helps model understand layout' },
  { command: 'diff screenshot', category: 'debugging', inAgentBrowser: true, inSellgentDoc: false, notes: '⚠️  Visual diff - detect layout changes' },
);

// 5. Browser control
checks.push(
  { command: 'set viewport', category: 'browser-control', inAgentBrowser: true, inSellgentDoc: false, notes: '⚠️  Resize browser - test mobile layouts' },
  { command: 'set device', category: 'browser-control', inAgentBrowser: true, inSellgentDoc: false, notes: '⚠️  Emulate devices - test responsive design' },
  { command: 'set offline', category: 'browser-control', inAgentBrowser: true, inSellgentDoc: false, notes: '⚠️  Test offline behavior' },
  { command: 'set media (dark/light)', category: 'browser-control', inAgentBrowser: true, inSellgentDoc: false, notes: '⚠️  Test dark mode' },
  { command: 'highlight', category: 'debugging', inAgentBrowser: true, inSellgentDoc: capabilities.includes('["highlight"'), notes: capabilities.includes('["highlight"') ? '✓ Now documented' : '⚠️  Highlight element visually - helps user verify target' },
  { command: 'clipboard read/write', category: 'interaction', inAgentBrowser: true, inSellgentDoc: capabilities.includes('["clipboard"'), notes: capabilities.includes('["clipboard"') ? '✓ Now documented' : '⚠️  Clipboard operations - useful for copy/paste workflows' },
);

// 6. Network
checks.push(
  { command: 'network requests', category: 'debugging', inAgentBrowser: true, inSellgentDoc: false, notes: '⚠️  View network traffic - debug API calls' },
  { command: 'network route', category: 'testing', inAgentBrowser: true, inSellgentDoc: false, notes: '⚠️  Mock API responses - testing' },
  { command: 'network har', category: 'debugging', inAgentBrowser: true, inSellgentDoc: false, notes: '⚠️  Export HAR file - share with developers' },
);

// 7. Advanced
checks.push(
  { command: 'diff url', category: 'comparison', inAgentBrowser: true, inSellgentDoc: false, notes: '⚠️  Compare two pages - useful for A/B testing' },
  { command: 'batch', category: 'efficiency', inAgentBrowser: true, inSellgentDoc: false, notes: '⚠️  Execute multiple commands - distinct from browser_batch tool' },
);

// Classify by priority
const critical = checks.filter(c => !c.inSellgentDoc && (
  c.command.includes('console') ||
  c.command.includes('errors') ||
  c.command.includes('scrollintoview') ||
  c.command.includes('dblclick') ||
  c.command.includes('mouse') ||
  c.command.includes('get attr') ||
  c.command.includes('get count') ||
  c.command.includes('download')
));

const useful = checks.filter(c => !c.inSellgentDoc && (
  c.command.includes('read [url]') ||
  c.command.includes('get html') ||
  c.command.includes('get box') ||
  c.command.includes('focus') ||
  c.command.includes('keyboard') ||
  c.command.includes('find role') ||
  c.command.includes('snapshot -c') ||
  c.command.includes('snapshot -d') ||
  c.command.includes('pdf') ||
  c.command.includes('highlight') ||
  c.command.includes('clipboard')
));

const specialized = checks.filter(c => !c.inSellgentDoc &&
  !critical.includes(c) && !useful.includes(c));

console.log('═══════════════════════════════════════════════════════════');
console.log('Capability Gap Analysis: agent-browser 0.31.1 vs sellgent');
console.log('═══════════════════════════════════════════════════════════\n');

console.log(`Total commands analyzed: ${checks.length}`);
console.log(`✓ Documented: ${checks.filter(c => c.inSellgentDoc).length}`);
console.log(`⚠️  Missing: ${checks.filter(c => !c.inSellgentDoc).length}\n`);

console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
console.log('CRITICAL GAPS (high impact on reliability)');
console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
for (const c of critical) {
  console.log(`  ${c.command.padEnd(30)} ${c.notes}`);
}

console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
console.log('USEFUL GAPS (moderate impact)');
console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
for (const c of useful) {
  console.log(`  ${c.command.padEnd(30)} ${c.notes}`);
}

console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
console.log('SPECIALIZED GAPS (niche use cases)');
console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
for (const c of specialized) {
  console.log(`  ${c.command.padEnd(30)} ${c.notes}`);
}

console.log('\n═══════════════════════════════════════════════════════════');
console.log('RECOMMENDATIONS');
console.log('═══════════════════════════════════════════════════════════\n');

console.log('Priority 1 (Add immediately - fixes current pain points):');
console.log('  • console / errors      → Debug JS failures');
console.log('  • scrollintoview        → Fix "element not in viewport" errors');
console.log('  • get attr / get count  → More flexible element inspection');
console.log('  • dblclick              → Some UIs require double-click\n');

console.log('Priority 2 (Add soon - improves success rate):');
console.log('  • mouse move/down/up    → Alternative to click for tricky UIs');
console.log('  • download              → Handle "Export CSV" buttons');
console.log('  • focus / keyboard type → Better keyboard interaction');
console.log('  • find role/text        → More reliable element location\n');

console.log('Priority 3 (Nice to have):');
console.log('  • snapshot options      → Reduce token usage');
console.log('  • pdf / clipboard       → Extended workflows');
console.log('  • highlight             → Better user feedback\n');

console.log('═══════════════════════════════════════════════════════════\n');
