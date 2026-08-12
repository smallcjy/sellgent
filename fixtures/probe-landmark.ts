/**
 * Stage-3 feasibility probe: can a landmark be checked by code alone?
 *
 * Route memory is the only memory kind with a real staleness risk, and STALE
 * (2605.06527) says a model judging its own memory's validity is 55.2% accurate
 * — not good enough to point at a write on a real account. So the check has to
 * be code, which means a landmark has to be stored in a shape code can decide.
 *
 * The interactive snapshot is already structured (perception.ts:220):
 *     - textbox "Price" [ref=e2]: 5999
 *     - button "Delete product" [ref=e5]
 * so a landmark can be {role, name} rather than free text, and "is it still
 * there" is a scan. This probe measures whether that actually holds up:
 *
 *   stability     — same page revisited: does the landmark still resolve?
 *                   A false negative drops the hint and falls back to
 *                   exploring. Cheap.
 *   selectivity   — does it also match on *other* pages of the same site?
 *                   A false positive injects a stale route and the model
 *                   clicks the wrong thing. Expensive.
 *
 * A landmark is only usable if it is both stable and selective. Neither number
 * needs an LLM to produce, which is the whole point.
 *
 * Run: npx tsx fixtures/probe-landmark.ts
 */

import { randomUUID } from 'node:crypto';
import { resolveBrowserBinary } from '../src/harness/channel/binary.js';
import { Channel, STEALTH_ARGS } from '../src/harness/channel/channel.js';
import { Perception } from '../src/harness/perception/perception.js';
import {
  parseLandmarks,
  resolves,
  pickLandmarks,
  checkLandmarks,
} from '../src/harness/memory/retrieval/landmark.js';

/** Pages to visit. Same site, different pages — that is what selectivity needs. */
const PAGES = [
  { label: 'form', url: 'https://www.w3schools.com/html/html_forms.asp' },
  { label: 'tables', url: 'https://www.w3schools.com/html/html_tables.asp' },
  { label: 'links', url: 'https://www.w3schools.com/html/html_links.asp' },
] as const;

async function main(): Promise<void> {
  const binary = resolveBrowserBinary();
  const channel = new Channel({
    binaryPath: binary.path,
    sessionName: `probe-landmark-${randomUUID().slice(0, 8)}`,
    timeoutMs: 30_000,
    maxOutput: 40_000,
    chromeArgs: [...STEALTH_ARGS],
  });
  const perception = new Perception(channel);

  /** Take one interactive snapshot of a url. */
  const snap = async (url: string): Promise<string> => {
    const opened = await channel.read(['open', url]);
    if (opened.kind === 'refused') throw new Error(`open refused: ${opened.message}`);
    const obs = await perception.structure();
    return obs.text;
  };

  try {
    console.log('Visit 1: ' + PAGES[0].url);
    const first = await snap(PAGES[0].url);
    const landmarks = parseLandmarks(first);
    console.log(`  ${landmarks.length} landmarks parsed from the snapshot`);
    if (landmarks.length === 0) {
      console.log('\nFAIL  nothing parsed — the {role, name} shape does not hold here.');
      return;
    }
    console.log('  sample: ' + landmarks.slice(0, 5).map((l) => `${l.role} "${l.name}"`).join(', '));

    // --- Stability: leave, come back, re-check every landmark. -------------
    console.log('\nLeaving and returning to the same page...');
    await snap(PAGES[1].url);
    const again = await snap(PAGES[0].url);

    const stable = landmarks.filter((l) => resolves(again, l));
    const stabilityRate = stable.length / landmarks.length;
    console.log(
      `\nSTABILITY   ${stable.length}/${landmarks.length} ` +
        `(${(stabilityRate * 100).toFixed(1)}%) resolved on revisit`,
    );
    const lost = landmarks.filter((l) => !resolves(again, l)).slice(0, 5);
    if (lost.length) {
      console.log('  lost: ' + lost.map((l) => `${l.role} "${l.name}"`).join(', '));
    }

    // --- Selectivity: how many also match on other pages of the site. -----
    // Measured over the landmarks that survived revisit; an unstable landmark
    // is already unusable, so its selectivity does not matter.
    console.log('\nChecking the same landmarks against other pages of the site...');
    const others: string[] = [];
    for (const page of PAGES.slice(1)) {
      others.push(await snap(page.url));
    }

    const unique = stable.filter((l) => !others.some((s) => resolves(s, l)));
    const selectivityRate = stable.length ? unique.length / stable.length : 0;
    console.log(
      `\nSELECTIVITY ${unique.length}/${stable.length} ` +
        `(${(selectivityRate * 100).toFixed(1)}%) matched this page only`,
    );
    const shared = stable.filter((l) => others.some((s) => resolves(s, l))).slice(0, 8);
    if (shared.length) {
      console.log(
        '  site-wide (chrome, not landmarks): ' +
          shared.map((l) => `${l.role} "${l.name}"`).join(', '),
      );
    }

    // --- What the real selector picks, and whether the gate agrees ---------
    // The two measurements above validate the idea. These two calls are what
    // route memory will actually run: pick at record time, check at inject time.
    const picked = pickLandmarks(first, others, 3);
    console.log('\nPICKED (what would be stored with the route):');
    for (const l of picked) console.log(`  ${l.role} "${l.name}"`);

    const gateOnSamePage = checkLandmarks(again, picked);
    const gateOnOtherPage = others.every((s) => !checkLandmarks(s, picked));
    console.log(`\nGATE  same page revisited: ${gateOnSamePage ? 'passes' : 'FAILS'}`);
    console.log(`      other pages of the site: ${gateOnOtherPage ? 'all rejected' : 'SOME PASS'}`);

    // --- Verdict ----------------------------------------------------------
    console.log('\n' + '─'.repeat(64));
    console.log(`stable landmarks that are also page-unique: ${unique.length}`);
    if (unique.length > 0) {
      console.log('sample: ' + unique.slice(0, 6).map((l) => `${l.role} "${l.name}"`).join(', '));
    }

    // Three conditions, and the last two are the ones that matter. A checker
    // that never fails would sail through a rounds-only success check while
    // clicking confidently on a page that moved.
    const ok = picked.length >= 2 && gateOnSamePage && gateOnOtherPage;
    console.log(
      ok
        ? '\nPASS  code-checked landmarks are viable: the picker finds page-unique\n' +
            '      anchors, the gate accepts the page they came from, and rejects\n' +
            '      every other page of the same site — with no model involved.'
        : '\nFAIL  ' +
            (picked.length < 2
              ? 'the picker found too few anchors.'
              : !gateOnSamePage
                ? 'the gate rejected the page the landmarks came from (false negative).'
                : 'the gate accepted a different page (false positive — the expensive one).'),
    );
    process.exitCode = ok ? 0 : 1;
  } finally {
    await channel.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
