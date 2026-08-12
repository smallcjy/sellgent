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
import { execChannel, type ChannelResult } from '../src/harness/channel/exec.js';
import { resolveBrowserBinary } from '../src/harness/channel/binary.js';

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
      // One header per cell, or these headers do not govern this row. Without
      // the count check an 11 × 2 colour picker inherits the SKU table's ten
      // headers just by sitting inside the same card, and every column it names
      // is wrong. A mismatch is not a near miss — it is the evidence.
      if (h.length) {
        return h.length === row.children.length
          ? Array.prototype.map.call(h, function (x) { return txt(x).slice(0, 18); })
          : [];
      }
      if (cur === document.body) break;
      cur = cur.parentElement;
    }
    return [];
  }

  // What names a control that is not in a grid: the nearest text before it.
  // A div reading 重量 followed by an input is the shape every form uses, and a
  // proper label element covers only the well-built ones.
  // (No backticks anywhere in here — this whole function is inside a template.)
  function precedingText(el) {
    var cur = el;
    for (var up = 0; up < 4 && cur && cur !== document.body; up++) {
      var sib = cur.previousElementSibling;
      while (sib) {
        var t = txt(sib);
        if (t && !sib.querySelector(CONTROL) && !sib.matches(CONTROL)) return t.slice(0, 24);
        sib = sib.previousElementSibling;
      }
      cur = cur.parentElement;
    }
    return '';
  }

  // A row is a row because it repeats. Same parent, same tag, same child count,
  // and holding a control: that is a set of peers, and being one of a set is
  // what makes an index mean something.
  //
  // Without this every two-field form container counts as a row, so its child
  // count gets compared against a header count that was never about it. That
  // produced "10 of 39 rows aligned" on the real page and read as broken
  // coordinates. The 8 SKU rows were right the whole time; the other 31 were
  // never rows. A wrong denominator, not a wrong address.
  //
  // It is also the definition the repetition design needs — one rule, not two.
  function peersOf(row) {
    var parent = row.parentElement;
    if (!parent) return null;
    var kids = parent.children, peers = [];
    for (var i = 0; i < kids.length; i++) {
      if (kids[i].tagName === row.tagName &&
          kids[i].children.length === row.children.length &&
          kids[i].querySelector(CONTROL)) peers.push(kids[i]);
    }
    return peers.length >= 2 ? peers : null;
  }

  // The level that holds the cells and the level that repeats need not be the
  // same one. On the real draft the colour list nests them two apart:
  //
  //   posting-field-list        11 children
  //     item                    <- repeats 11 times, so this is the instance
  //       colour-item           <- 3 cells, so this is where the column lives
  //
  // rowOf finds the innermost grouping, which has no peers at all, so asking it
  // for the instance index returns nothing and eleven 自定义名称 fields — the
  // exact targets the recorded run wrote to — end up sharing one name. Take the
  // column from the innermost grouping and the index from the lowest ancestor
  // that actually has peers, and both come out right.
  function instanceOf(row) {
    var cur = row;
    while (cur && cur !== document.body) {
      var p = peersOf(cur);
      if (p) return { peers: p, at: cur };
      cur = cur.parentElement;
    }
    return null;
  }

  function derive(target) {
    var address = pathTo(target), found;
    try { found = document.querySelectorAll(address); } catch (e) { return { outcome: 'refused', why: 'invalid selector' }; }
    if (found.length !== 1) return { outcome: 'refused', why: 'matched ' + found.length, address: address };
    if (found[0] !== target) return { outcome: 'wrong', address: address, hit: txt(found[0]).slice(0, 30) };

    // Coordinates are display, and absent whenever the target is not a cell of a
    // grid row. An ordinary form field is perfectly addressable without being a
    // cell, and saying so beats inventing a column for it.
    //
    // Two independent signals make a container a grid row, and either is enough.
    // Peers: it is one of several same-shaped siblings. Headers: its cells line
    // up one-to-one with headers in scope. Requiring peers alone loses the
    // single-row grid, which is exactly scrolling-columns.html — one row whose
    // ten cells match ten headers, unnamed the moment repetition was the only test.
    var row = rowOf(target), coords = null, rep = row ? instanceOf(row) : null;
    if (row) {
      var cell = null, kids = row.children;
      for (var i = 0; i < kids.length; i++) if (kids[i] === target || kids[i].contains(target)) { cell = kids[i]; break; }
      var heads = cell ? headersFor(row) : [];
      if (cell && (rep || (heads.length && heads.length === row.children.length))) {
        var inCell = Array.prototype.slice.call(cell.querySelectorAll(CONTROL));
        var col = Array.prototype.indexOf.call(row.children, cell) + 1;
        var idx = rep ? rep.peers.indexOf(rep.at) + 1 : 1;
        coords = {
          // Keyed on the group's own path, not a bare index: two grids on one
          // page share indices, and keying a report on that merges them.
          groupPath: pathTo(rep ? rep.at.parentElement : row.parentElement),
          instance: idx,
          of: rep ? rep.peers.length : 1,
          col: col,
          within: inCell.length > 1 ? inCell.indexOf(target) + 1 : null,
          // A row whose first cell holds no text has no name of its own. Its
          // position is then the only handle, and "row 2" is what a human says.
          label: txt(row.children[0]).slice(0, 20) || 'row ' + idx,
          cells: row.children.length,
          headers: heads.length,
          header: heads[col - 1] || 'col ' + col,
          // Whether each half of the name is something a human reads or a number
          // standing in for one. A unique name built from two indices is an
          // address wearing a costume, and a card printing "row 3 ⋅ col 2" has
          // told the human nothing. Counted separately or the rate lies.
          labelReal: !!txt(row.children[0]),
          headerReal: !!heads[col - 1]
        };
      }
    }

    // The handle a human would use — what the model gets to say and the card has
    // to print. A third component only where a cell holds several controls
    // (长/宽/高), because that is where row and column stop being enough. The
    // placeholder is preferred there but only when it actually discriminates:
    // three inputs all reading 请输入 name nothing, and the index does.
    var third = '';
    if (coords && coords.within) {
      var sibs = Array.prototype.slice.call(cell.querySelectorAll(CONTROL))
        .map(function (e) { return e.placeholder || ''; });
      var distinct = sibs.filter(function (p, k) { return p && sibs.indexOf(p) === k; }).length === sibs.length;
      third = ' ⋅ ' + (distinct ? target.placeholder : '#' + coords.within);
    }
    var name = coords
      ? coords.label + ' ⋅ ' + coords.header + third
      : (target.getAttribute('aria-label') || target.labels && target.labels[0] && txt(target.labels[0]) ||
         precedingText(target) || target.placeholder || target.name || '');
    return { outcome: 'correct', address: address, coords: coords, name: name, named: !!coords };
  }

  var all = Array.prototype.slice.call(document.querySelectorAll(CONTROL)).filter(function (el) {
    return el.type !== 'hidden' && el.offsetParent !== null;
  });
  return JSON.stringify({ total: all.length, results: all.slice(0, 250).map(derive) });
})()
`;

interface Coords {
  groupPath: string;
  instance: number;
  of: number;
  col: number;
  within: number | null;
  label: string;
  cells: number;
  headers: number;
  header: string;
  labelReal: boolean;
  headerReal: boolean;
}
interface Derived {
  outcome: 'correct' | 'refused' | 'wrong';
  address?: string;
  why?: string;
  hit?: string;
  coords?: Coords | null;
  name?: string;
  named?: boolean;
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
let namedUnique = 0;
let namedOf = 0;
let readableTotal = 0;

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
  const sample = correct.find((r) => r.coords) ?? correct[0];
  if (sample) {
    console.log(`    address  ${sample.address}`);
    console.log(`    name     ${sample.name || '(none)'}`);
  }
  for (const r of refused.slice(0, 3)) console.log(`    refused  ${r.why}  ${r.address ?? ''}`);
  for (const w of wrong.slice(0, 5)) console.log(`    ✗ WRONG  ${w.address} → hit "${w.hit}"`);

  // The repetitions on the page — what a matrix card would be built on. One line
  // each: instances, cells per instance, and whether those cells line up with
  // headers, because a grid that does not align cannot name its own columns.
  const groups = new Map<string, Coords[]>();
  for (const r of correct) {
    if (!r.coords) continue;
    const g = groups.get(r.coords.groupPath) ?? [];
    g.push(r.coords);
    groups.set(r.coords.groupPath, g);
  }
  if (groups.size) {
    console.log(`    ${groups.size} repetition(s):`);
    for (const g of [...groups.values()].slice(0, 8)) {
      const c = g[0]!;
      const labels = [...new Set(g.map((x) => x.label))].filter(Boolean);
      console.log(
        `      ${String(c.of).padStart(2)} × ${String(c.cells).padStart(2)} cells  ` +
          `${c.headers ? `${String(c.headers).padStart(2)} headers ${c.cells === c.headers ? '✓' : '✗ misaligned'}` : 'no headers  '}` +
          `   ${labels.slice(0, 3).join(' / ').slice(0, 46)}${labels.length > 3 ? ` … +${labels.length - 3}` : ''}`,
      );
    }
    const withHeaders = [...groups.values()].filter((g) => g[0]!.headers > 0);
    const aligned = withHeaders.filter((g) => g[0]!.cells === g[0]!.headers).length;
    findings.push(
      withHeaders.length === 0
        ? `~ ${name}: ${groups.size} repetition(s), none carrying headers — rows are addressable, columns have no names here`
        : aligned === withHeaders.length
          ? `✓ ${name}: every repetition carrying headers lines its cells up with them (${aligned}/${withHeaders.length}) — the column is countable`
          : `✗ ${name}: ${aligned}/${withHeaders.length} repetitions align with their headers — some columns cannot be named by counting`,
    );
  }

  // B. Can the model name a target instead of addressing it? A name is only a
  // handle if it resolves to one thing, so uniqueness is the whole test.
  const tally = new Map<string, number>();
  for (const r of correct) if (r.name) tally.set(r.name, (tally.get(r.name) ?? 0) + 1);
  const unique = correct.filter((r) => r.name && tally.get(r.name) === 1);
  const collided = correct.filter((r) => r.name && tally.get(r.name)! > 1);
  const nameless = correct.filter((r) => !r.name);
  // Of the names that resolve, how many say something? A name whose row and
  // column are both numbers is unique and useless — it cannot go on a card.
  const readable = unique.filter(
    (r) => !r.coords || (r.coords.labelReal && r.coords.headerReal),
  );
  const halfNumeric = unique.filter(
    (r) => r.coords && r.coords.labelReal !== r.coords.headerReal,
  );
  const allNumeric = unique.filter(
    (r) => r.coords && !r.coords.labelReal && !r.coords.headerReal,
  );
  console.log(
    `    nameable ${unique.length}/${correct.length}  ` +
      `(${collided.length} collide, ${nameless.length} have no handle at all)`,
  );
  console.log(
    `      of those: ${readable.length} fully readable, ${halfNumeric.length} half numeric, ` +
      `${allNumeric.length} pure "row N ⋅ col M"`,
  );
  readableTotal += readable.length;
  for (const [n, c] of [...tally.entries()].filter(([, c]) => c > 1).slice(0, 3)) {
    console.log(`      collision ×${c}: "${n}"`);
  }
  namedUnique += unique.length;
  namedOf += correct.length;
  findings.push(
    unique.length === correct.length
      ? `✓ ${name}: every target has a name resolving to exactly it — the model need not address anything`
      : `~ ${name}: ${unique.length}/${correct.length} targets uniquely nameable; ` +
        `${collided.length + nameless.length} would still need an address`,
  );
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
    `\n  ${totalCorrect} correct · ${totalRefused} refused · ${totalWrong} wrong` +
      `\n  ${namedUnique}/${namedOf} uniquely nameable, ${readableTotal} of them readable ` +
      `(${namedOf ? ((100 * readableTotal) / namedOf).toFixed(0) : 0}%) — what the model can say instead of an address\n\n` +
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
