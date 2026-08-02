#!/usr/bin/env tsx
/**
 * One derivation rule, four page shapes. Does it stay honest on markup it was
 * not developed against?
 *
 * Structural addressing was worked out on the AliExpress SKU grid, which is the
 * exact way a site-specific dependency gets built by accident: the rule looks
 * general, and every page it has ever seen happens to supply what it assumes.
 * The geometry that labels columns today failed that way — a general mechanism
 * resting on a single-scroll-context assumption, confidently wrong on 36 of 93
 * real snapshots. A confident wrong answer, not a crash.
 *
 * So the rule is written once here, and the same code runs against four shapes
 * that disagree about everything an address might lean on:
 *
 *   plain-table.html      native <table>, no ids, no classes, semantic <td>
 *   scrolling-columns.html divs with ids, headers and body on separate scrolls
 *   anonymous-grid.html   divs, no ids, no classes, `display:contents` rows —
 *                         geometry reads zeros, role+name is identical throughout
 *   the real draft        divs with classes, a virtual holder, a 3-input cell
 *
 * **The criterion is one number.** Each target lands in exactly one of three
 * outcomes, and only the third is a failure:
 *
 *   correct   the address resolves to exactly the intended element
 *   refused   the rule declined — no unique address, so no write would happen
 *   wrong     the address resolves to exactly one element, and it is a
 *             different one                                    ← must be 0
 *
 * `refused` is a pass. Site-independence cannot come from a rule that covers
 * every markup anyone will ever write; it can only come from a rule that knows
 * when it has failed. An unseen site must either work or refuse audibly — never
 * write into the wrong cell.
 *
 * Identity, not value, decides `correct`: the real draft's cells are all empty,
 * so comparing values would pass on `"" === ""` whichever cell got hit. On the
 * local fixtures a sample is additionally written and read back, which proves
 * the whole path including the channel. **The real draft is never written to.**
 *
 * Run:  npx tsx fixtures/probe-address-shapes.ts            (three fixtures)
 *       CDP_PORT=9222 npx tsx fixtures/probe-address-shapes.ts   (attached tab)
 */

import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { execChannel, type ChannelResult } from '../src/channel/exec.js';
import { resolveBrowserBinary } from '../src/channel/binary.js';

const execFileAsync = promisify(execFile);
const binary = resolveBrowserBinary();
const CDP_PORT = process.env.CDP_PORT?.trim();
const SESSION = `sellgent-shapes-${randomUUID().slice(0, 8)}`;

async function raw(argv: readonly string[], json = false): Promise<ChannelResult> {
  if (!CDP_PORT) {
    return execChannel(argv, {
      binaryPath: binary.path,
      sessionName: SESSION,
      timeoutMs: 45_000,
      maxOutput: 400_000,
      ...(json ? { json: true } : {}),
    });
  }
  const flags = ['--cdp', CDP_PORT, '--max-output', '400000'];
  if (json) flags.push('--json');
  try {
    const { stdout, stderr } = await execFileAsync(binary.path, [...flags, ...argv], {
      timeout: 90_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    return { exitCode: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    return {
      exitCode: typeof e.code === 'number' ? e.code : 1,
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? e.message ?? '',
    };
  }
}

const PAYLOAD = ['value', 'count', 'result', 'url', 'title', 'text'] as const;

function envelope(result: ChannelResult): string {
  const text = result.stdout.trim();
  const start = text.indexOf('{');
  if (start !== -1) {
    try {
      const parsed = JSON.parse(text.slice(start)) as { data?: Record<string, unknown> };
      const d = parsed?.data ?? {};
      for (const k of PAYLOAD) {
        if (k in d) return d[k] === null || d[k] === undefined ? '' : String(d[k]);
      }
      return '';
    } catch {
      /* fall through to the rendered form */
    }
  }
  return text
    .split('\n')
    .filter((l) => l.trim() && !l.startsWith('--- AGENT'))
    .join(' ')
    .slice(0, 200);
}

async function evalJson<T>(js: string): Promise<T | undefined> {
  const text = envelope(await raw(['eval', js], true));
  try {
    return JSON.parse(text) as T;
  } catch {
    if (text) console.log(`    (unparsed: ${text.slice(0, 180)})`);
    return undefined;
  }
}

/**
 * The rule under test, as one injected function.
 *
 * It has to run in the page: a CSS address is only meaningful against a live
 * DOM, and deriving it there means the identity check happens in the same
 * breath as the derivation. That is what makes the address self-certifying —
 * it is returned only if it was already proven to resolve back to the element
 * it came from.
 *
 * Two things are deliberately kept apart, which is the whole point of the
 * change this probe is clearing the way for:
 *
 *   `address`  identity. Positional, scroll-invariant, what a write binds to.
 *   `coords`   display. Row and column numbers for a human to read, and null
 *              whenever the target is not in a row — an ordinary form field is
 *              perfectly addressable without being a cell.
 */
const DERIVE = `
(() => {
  var CONTROL = 'input,textarea,select';
  function esc(s) { return (window.CSS && CSS.escape) ? CSS.escape(s) : s; }
  function uniq(sel) { try { return document.querySelectorAll(sel).length === 1; } catch (e) { return false; } }
  function txt(el) { return ((el && el.textContent) || '').trim().replace(/\\s+/g, ' '); }

  // The row: the nearest ancestor with two or more direct children that *wrap* a
  // control. One wrapper means a field; two means the thing groups peers — the
  // rule collectCellRefs already uses in production.
  //
  // "Wrap" is doing real work. Counting any child that holds a control makes a
  // cell of three inputs (长/宽/高, or Size here) indistinguishable from a row of
  // three cells, and the cell wins because it is nearer. The discriminator is
  // one level down: a row's children *contain* controls, a cell's children *are*
  // controls.
  function rowOf(el) {
    var cur = el.parentElement;
    while (cur && cur !== document.body) {
      var n = 0, kids = cur.children;
      for (var i = 0; i < kids.length; i++) {
        if (!kids[i].matches(CONTROL) && kids[i].querySelector(CONTROL)) n++;
      }
      if (n >= 2) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  // A positional path, cut short at the nearest ancestor with a unique id.
  // No class names anywhere: a class is a name the site chose, and leaning on
  // one is exactly the dependency this is checking for.
  function pathTo(el) {
    var parts = [], cur = el;
    while (cur && cur !== document.body && cur.parentElement) {
      if (cur.id && uniq('#' + esc(cur.id))) { parts.unshift('#' + esc(cur.id)); return parts.join(' > '); }
      var i = Array.prototype.indexOf.call(cur.parentElement.children, cur) + 1;
      parts.unshift('*:nth-child(' + i + ')');
      cur = cur.parentElement;
    }
    parts.unshift('body');
    return parts.join(' > ');
  }

  // The headers governing a row: walk out until a scope carries some, and stop
  // at the first one that does. Scoping by ancestry rather than querying the
  // page keeps a second table's headers off this row — while still reaching
  // body, which is where headers end up when they sit in a sibling container
  // scrolling independently of the rows.
  function headersFor(row) {
    var cur = row;
    while (cur) {
      var h = cur.querySelectorAll('[role=columnheader],th');
      if (h.length) return Array.prototype.map.call(h, function (x) { return txt(x).slice(0, 18); });
      if (cur === document.body) break;
      cur = cur.parentElement;
    }
    return [];
  }

  function derive(target) {
    var address = pathTo(target), found;
    try { found = document.querySelectorAll(address); } catch (e) { return { outcome: 'refused', why: 'invalid selector' }; }
    if (found.length !== 1) return { outcome: 'refused', why: 'matched ' + found.length, address: address };
    if (found[0] !== target) return { outcome: 'wrong', address: address, hit: txt(found[0]).slice(0, 30) };

    var row = rowOf(target), coords = null;
    if (row && row.parentElement) {
      var cell = null, kids = row.children;
      for (var i = 0; i < kids.length; i++) if (kids[i] === target || kids[i].contains(target)) { cell = kids[i]; break; }
      if (cell) {
        var inCell = Array.prototype.slice.call(cell.querySelectorAll(CONTROL));
        var heads = headersFor(row);
        coords = {
          // The row's own path, not its index: two rows in two different tables
          // share an index, and keying a report on that silently merges them.
          rowPath: pathTo(row),
          row: Array.prototype.indexOf.call(row.parentElement.children, row) + 1,
          col: Array.prototype.indexOf.call(row.children, cell) + 1,
          within: inCell.length > 1 ? inCell.indexOf(target) + 1 : null,
          label: txt(row.children[0]).slice(0, 20),
          cells: row.children.length,
          headers: heads.length,
          header: heads[Array.prototype.indexOf.call(row.children, cell)] || '(none)'
        };
      }
    }
    return { outcome: 'correct', address: address, coords: coords };
  }

  var all = Array.prototype.slice.call(document.querySelectorAll(CONTROL)).filter(function (el) {
    return el.type !== 'hidden' && el.offsetParent !== null;
  });
  return JSON.stringify({ total: all.length, results: all.slice(0, 250).map(derive) });
})()
`;

interface Coords {
  rowPath: string;
  row: number;
  col: number;
  within: number | null;
  label: string;
  cells: number;
  headers: number;
  header: string;
}
interface Derived {
  outcome: 'correct' | 'refused' | 'wrong';
  address?: string;
  why?: string;
  hit?: string;
  coords?: Coords | null;
}
interface Shape {
  name: string;
  total: number;
  results: Derived[];
}

const findings: string[] = [];
let totalWrong = 0;
let totalCorrect = 0;
let totalRefused = 0;

async function measure(name: string): Promise<Shape | undefined> {
  const got = await evalJson<{ total: number; results: Derived[] }>(DERIVE);
  if (!got) {
    console.log(`  ✗ ${name}: derivation did not run`);
    return undefined;
  }
  const shape: Shape = { name, ...got };
  const correct = shape.results.filter((r) => r.outcome === 'correct');
  const refused = shape.results.filter((r) => r.outcome === 'refused');
  const wrong = shape.results.filter((r) => r.outcome === 'wrong');
  totalCorrect += correct.length;
  totalRefused += refused.length;
  totalWrong += wrong.length;

  console.log(
    `\n  ${name}: ${shape.total} control(s) — ` +
      `${correct.length} correct, ${refused.length} refused, ${wrong.length} WRONG`,
  );
  const sample = correct[0];
  if (sample) {
    console.log(`    address  ${sample.address}`);
    console.log(
      `    coords   ${
        sample.coords
          ? `row ${sample.coords.row} "${sample.coords.label}", col ${sample.coords.col}` +
            `${sample.coords.within ? ` [${sample.coords.within}]` : ''} → "${sample.coords.header}"` +
            `  (${sample.coords.cells} cells / ${sample.coords.headers} headers)`
          : 'none — not in a row'
      }`,
    );
  }
  for (const r of refused.slice(0, 3)) console.log(`    refused  ${r.why}  ${r.address ?? ''}`);
  for (const w of wrong.slice(0, 5)) console.log(`    ✗ WRONG  ${w.address} → hit "${w.hit}"`);

  // Do the row's cells line up one-to-one with its headers? If they do, column
  // attribution is counting, not geometry — and counting has no scroll to
  // survive. Measured, not assumed: it holds on the real page and needs to hold
  // elsewhere before anything is built on it.
  const withCoords = correct.map((r) => r.coords).filter((c): c is Coords => !!c);
  const rowsSeen = new Map<string, Coords>();
  for (const c of withCoords) if (!rowsSeen.has(c.rowPath)) rowsSeen.set(c.rowPath, c);
  const aligned = [...rowsSeen.values()].filter((c) => c.cells === c.headers).length;
  if (rowsSeen.size) {
    for (const c of [...rowsSeen.values()].slice(0, 10)) {
      console.log(
        `    row ${String(c.row).padStart(2)} "${c.label.padEnd(12).slice(0, 12)}"  ` +
          `${String(c.cells).padStart(2)} cells / ${String(c.headers).padStart(2)} headers  ` +
          `${c.cells === c.headers ? '✓' : '✗ misaligned'}`,
      );
    }
    console.log(`    headers  ${aligned}/${rowsSeen.size} row(s) have cells === headers`);
    findings.push(
      aligned === rowsSeen.size
        ? `✓ ${name}: cells line up one-to-one with headers on every row — column attribution can be counting, not geometry`
        : `~ ${name}: ${aligned}/${rowsSeen.size} rows align with their headers — counting alone will not name the column here`,
    );
  }
  return shape;
}

/** Prove the whole path on a fixture: write through the channel, read back everyone. */
async function proveWrites(shape: Shape): Promise<void> {
  const correct = shape.results
    .map((r, i) => ({ r, i }))
    .filter((x) => x.r.outcome === 'correct' && x.r.address);
  if (!correct.length) return;
  const multi = correct.find((x) => x.r.coords?.within);
  const picks = [correct[0]!, multi ?? correct[Math.floor(correct.length / 2)]!, correct.at(-1)!];

  for (const [n, pick] of picks.entries()) {
    const value = `7${n}.0${n}`;
    const w = await raw(['fill', pick.r.address!, value]);
    const holders = await evalJson<number[]>(`
      (() => {
        var all = Array.prototype.slice.call(document.querySelectorAll('input,textarea,select'))
          .filter(function (el) { return el.type !== 'hidden' && el.offsetParent !== null; });
        var out = [];
        all.forEach(function (el, i) { if (el.value === ${JSON.stringify(value)}) out.push(i); });
        return JSON.stringify(out);
      })()
    `);
    const ok = holders?.length === 1 && holders[0] === pick.i;
    console.log(
      `    ${ok ? '✓' : '✗'} write "${value}" → target ${pick.i}, landed in ` +
        `${holders?.length ? holders.join(',') : 'none'} (exit ${w.exitCode})`,
    );
    if (!ok) {
      findings.push(
        `✗ ${shape.name}: a verified address wrote to ${holders?.length ? `index ${holders.join(',')}` : 'nothing'} ` +
          `instead of ${pick.i} — the identity check passed but the channel disagreed`,
      );
      totalWrong += 1;
    }
  }
}

async function main(): Promise<void> {
  console.log(
    CDP_PORT
      ? `\n  mode: attached to the tab on port ${CDP_PORT} — read-only, no writes`
      : '\n  mode: local fixtures — derivation plus a written sample',
  );

  try {
    if (CDP_PORT) {
      const url = envelope(await raw(['get', 'url'], true));
      console.log(`  tab:  ${url.slice(0, 100)}`);
      if (!url.includes('product_publish')) {
        console.log('  ✗ the attached tab is not on the product page — navigate it and rerun');
        process.exitCode = 1;
        return;
      }
      await measure('real draft');
    } else {
      for (const file of ['plain-table.html', 'scrolling-columns.html', 'anonymous-grid.html']) {
        await raw(['open', pathToFileURL(join(process.cwd(), 'fixtures/pages', file)).href]);
        const shape = await measure(file);
        if (shape) await proveWrites(shape);
      }
    }
  } finally {
    if (!CDP_PORT) await raw(['close']).catch(() => {});
  }

  console.log('\n═══ Findings ═══\n');
  for (const f of findings) console.log(`  ${f}`);

  console.log(
    `\n  ${totalCorrect} correct · ${totalRefused} refused · ${totalWrong} wrong\n\n` +
      (totalWrong === 0
        ? '  ✓ PASS — no address resolved to an element other than its target.\n' +
          '    Refusals are a pass: the rule declining is the property that makes an\n' +
          '    unseen site safe, since the alternative to refusing is guessing.\n'
        : `  ✗ FAIL — ${totalWrong} address(es) pointed at the wrong element. The rule is\n` +
          '    confidently wrong somewhere, which is the failure mode the geometry had.\n'),
  );
  if (totalWrong > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
