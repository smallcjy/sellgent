#!/usr/bin/env tsx

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Channel } from '../src/harness/channel/channel.js';
import { Perception } from '../src/harness/perception/perception.js';
import { Gate } from '../src/harness/gate/gate.js';
import { CapabilityRuntime } from '../src/harness/memory/capability/runtime.js';
import { PAGE_CAPABILITY_REGISTRY } from '../src/harness/kernel/tools.js';
import { resolveBrowserBinary } from '../src/harness/channel/binary.js';

const PAGE = `<!doctype html>
<html><body>
  <p>总sku数量：2</p>
  <table class="ait-table">
    <thead><tr><th>SKU编码</th><th>零售价(CNY)</th><th>库存</th></tr></thead>
    <tbody>
      <tr><td>SKU-A</td><td><input id="retail-a" value="10"></td><td><input value="1"></td></tr>
      <tr><td>SKU-B</td><td><input id="retail-b" value="20"></td><td><input value="2"></td></tr>
    </tbody>
  </table>
</body></html>`;

let failures = 0;

function check(label: string, pass: boolean, detail?: string): void {
  console.log(`${pass ? '✓' : '✗'} ${label}`);
  if (!pass) {
    failures++;
    if (detail) console.log(`  ${detail}`);
  }
}

async function value(channel: Channel, selector: string): Promise<string> {
  const outcome = await channel.read(['get', 'value', selector]);
  if (outcome.kind === 'refused') throw new Error(outcome.message);
  return outcome.result.stdout;
}

async function main(): Promise<void> {
  const fixtureDir = await mkdtemp(join(tmpdir(), 'sellgent-composite-'));
  const fixturePath = join(fixtureDir, 'table.html');
  await writeFile(fixturePath, PAGE, 'utf8');

  const channel = new Channel({
    binaryPath: resolveBrowserBinary().path,
    sessionName: `sellgent-composite-${randomUUID().slice(0, 8)}`,
    timeoutMs: 30_000,
    maxOutput: 40_000,
  });
  const perception = new Perception(channel);
  const autoApprovals: string[] = [];
  const gate = new Gate({
    channel,
    perception,
    ask: async () => 'y',
    onAutoApproved: (summary) => autoApprovals.push(summary),
    permissionLevel: 'accept-writes',
  });

  try {
    const opened = await channel.read(['open', pathToFileURL(fixturePath).href]);
    if (opened.kind === 'refused') throw new Error(opened.message);

    const registry = PAGE_CAPABILITY_REGISTRY.refresh();
    const capability = registry.capabilities.find((item) => item.id === 'aliexpress-sku-table');
    if (!capability) throw new Error('aliexpress-sku-table capability is not installed');

    const runtime = new CapabilityRuntime(channel);
    const resolved = runtime.resolve(
      capability,
      'browser_table_fill_text',
      JSON.stringify({ values: { retail: '99.50' }, purpose: 'Set fixture prices' }),
    );
    if (!resolved.ok) throw new Error(resolved.message);

    const beforeA = await value(channel, '#retail-a');
    const beforeB = await value(channel, '#retail-b');
    const outcome = await gate.requestCompositeWrite(
      resolved.invocation,
      'Set fixture prices',
    );
    const afterA = await value(channel, '#retail-a');
    const afterB = await value(channel, '#retail-b');

    console.log('\nAudit snapshot');
    console.log(`1  BEFORE      SKU-A=${beforeA.trim()}  SKU-B=${beforeB.trim()}`);
    console.log(`2  GATE        ${autoApprovals[0] ?? '(missing)'}`);
    if (outcome.kind === 'ran') {
      console.log(`3  APPROVED    ${outcome.audit?.approvalMode ?? '(missing)'} credential, manifest bound`);
      console.log(`4  WRITE       ${outcome.result.stdout}`);
      console.log(`5  VERIFY      ${outcome.verdict?.ok ? outcome.verdict.observed : 'failed'}`);
    } else {
      console.log(`3  REFUSED     ${outcome.message}`);
    }
    console.log(`6  AFTER       SKU-A=${afterA.trim()}  SKU-B=${afterB.trim()}`);

    check('composite write ran through Gate', outcome.kind === 'ran');
    if (outcome.kind === 'ran') {
      check('approval metadata came from one credential', Boolean(outcome.audit?.credentialId));
      check('readback verified every approved cell', outcome.verdict?.ok === true);
    }
    check('both fixture cells hold the approved value', afterA.includes('99.50') && afterB.includes('99.50'));
  } finally {
    await channel.close();
    await rm(fixtureDir, { recursive: true, force: true });
  }

  console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) failed.`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
