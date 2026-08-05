/* Page-side library for the CSP SKU price table.  Installed once via
 * `agent-browser eval --stdin < table.js`, then driven by tiny one-line evals
 * (`__abT.scan()`, `__abT.set(...)`, `__abT.read()`).
 *
 * WHY A PERSISTENT LIBRARY INSTEAD OF ONE EVAL PER ACTION
 * ------------------------------------------------------
 * Every agent-browser invocation is a process launch (~0.3-0.5s). The old flow
 * spent one launch per field per row -- 24 countries x 3 SKUs was 70+ launches
 * plus a re-snapshot after each. Installing the whole locator/writer library in
 * ONE eval lets every later step be a single cheap call, and lets the driver
 * write every cell of every row in a single round-trip.
 *
 * It also gives us a free navigation detector: `window.__abT` only survives as
 * long as the document does. If it vanished, the page reloaded -- which is a
 * RED LINE violation (unsaved data lost), so the driver aborts loudly instead of
 * silently re-filling a blank form.
 *
 * COLUMNS: cell N of a row belongs to header N (verified live: 10/10 and 25/25).
 * That mapping is exact and IMMUNE TO HORIZONTAL SCROLLING. Geometry (match a
 * control to the header whose x-span contains it) is only the fallback for markup
 * where the cell count disagrees with the header count -- it silently misplaced
 * prices whenever a click had auto-scrolled the grid sideways.
 *
 * ROWS: paired across containers BY SKU NAME, never by ordinal position. The
 * containers are independent virtual scrollers with different row heights, so the
 * same index means different SKUs in each. `scan()` reports which strategy ran
 * (`row source`, `joinBy`) so a layout change surfaces instead of misfilling.
 *
 * WHAT DOES **NOT** BELONG IN THIS FILE
 * -------------------------------------
 * Anything agent-browser already does natively. Scrolling a target clear of the
 * sticky header/footer is `scrollintoview`; finding what is clickable inside a
 * portalled overlay is `snapshot -i -c`; clicking it is `click @eN`. Hand-rolling
 * those in JS here was a wrong turn: it duplicated native commands AND lost their
 * best feature -- agent-browser refuses a click that would land on a covering
 * element and names the covering element, which injected JS cannot know.
 *
 * Snapshot refs (@e39) are never used for CELL addressing: they are regenerated on
 * every snapshot and are meaningless after a re-render. They ARE the right tool for
 * transient overlays (dropdown panels, modals), which the driver handles.
 */
(() => {
  const NS = '__abT';
  const VER = 12;

  /* ---------------------------------------------------------------- utils */

  // The publish page is a micro-app; parts of it may sit behind shadow roots.
  // Plain document.querySelectorAll would miss those, so walk shadow trees too.
  function deepAll(sel, root) {
    const out = [];
    const seen = new Set();
    (function walk(r) {
      if (!r || seen.has(r)) return;
      seen.add(r);
      let hits = [];
      try { hits = [].slice.call(r.querySelectorAll(sel)); } catch (e) { /* bad sel */ }
      for (const h of hits) out.push(h);
      let all = [];
      try { all = [].slice.call(r.querySelectorAll('*')); } catch (e) { /* noop */ }
      for (const el of all) if (el.shadowRoot) walk(el.shadowRoot);
    })(root || document);
    return out;
  }

  const txt = (el) => ((el && el.textContent) || '').replace(/\s+/g, ' ').trim();

  function rect(el) {
    try { return el.getBoundingClientRect(); } catch (e) { return null; }
  }

  // "Laid out" != "on screen". Country columns are legitimately scrolled out of
  // view horizontally, so we must NOT require them to be inside the viewport --
  // only that they occupy space and are not display:none / visibility:hidden.
  function laidOut(el) {
    const r = rect(el);
    if (!r || r.width <= 0 || r.height <= 0) return false;
    if (!el.offsetParent && getComputedStyle(el).position !== 'fixed') return false;
    const st = getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none';
  }

  const num = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = parseFloat(String(v).replace(/[,\s¥$]/g, ''));
    return isNaN(n) ? null : n;
  };

  /* -------------------------------------------------------------- headers */

  const HDR_SEL = 'th,[role=columnheader],[class*=columnheader],[class*="table-th"],' +
                  '[class*="head-cell"],[class*="header-cell"]';

  // Header text -> logical field key.
  //   "* 零售价(CNY)"        -> retail        (base column)
  //   "俄罗斯 零售价(CNY)"    -> cn:俄罗斯     (per-country column)
  //   "* 货值(CNY)"          -> declared
  function classify(raw) {
    const t = raw.replace(/^[\s*✱＊]+/, '').replace(/\s+/g, ' ').trim();
    if (!t) return null;
    const bare = t.replace(/\s*[（(]\s*CNY\s*[）)]\s*/g, '').replace(/\s+/g, '').trim();

    if (/^零售价$/.test(bare)) return 'retail';
    if (/^货值$/.test(bare)) return 'declared';
    if (/^(商家仓库存|库存)$/.test(bare)) return 'stock';
    if (/^是否原箱$/.test(bare)) return 'origbox';
    if (/^重量/.test(bare)) return 'weight';
    if (/^包装尺寸/.test(bare)) return 'package';
    if (/^物流属性$/.test(bare)) return 'logistics';
    if (/^(SKU编码|SKU编号)$/i.test(bare)) return 'code';
    if (/^运费/.test(bare)) return 'shipping';
    if (/^规格/.test(bare)) return 'spec';

    // Anything else ending in 零售价 is a country column.
    const m = bare.match(/^(.+?)零售价$/);
    if (m && m[1] && m[1].length <= 12) return 'cn:' + m[1];
    return null;
  }

  function columns(root) {
    const seen = new Map();      // key -> column record (first wins)
    const cols = [];
    for (const h of deepAll(HDR_SEL, root)) {
      if (!laidOut(h)) continue;
      const raw = txt(h);
      const key = classify(raw);
      if (!key) continue;
      const r = rect(h);
      const rec = { key, label: raw, x0: r.left, x1: r.right, el: h };
      // Sticky/fixed tables can render a header twice (real + clone). They land
      // on the same x-span, so dedupe on key and keep the widest one.
      const prev = seen.get(key);
      if (prev) {
        if (r.width > prev.x1 - prev.x0) { prev.x0 = r.left; prev.x1 = r.right; prev.el = h; }
        continue;
      }
      seen.set(key, rec);
      cols.push(rec);
    }
    cols.sort((a, b) => a.x0 - b.x0);
    cols.forEach((c, i) => { c.i = i; });
    return cols;
  }

  /* ------------------------------------------------------------- grids ---- */

  // The real CSP page splits the SKU editor across SEVERAL sibling tables that
  // OVERLAP in x (all of them start at the same left edge and scroll
  // independently): one holds the base fields (零售价/货值/库存/原箱/重量/尺寸/
  // 物流/编码), another holds the 24 per-country price columns, and unrelated
  // tables (服务条款) sit in the same coordinate space.
  //
  // That makes a single global geometry pass WRONG, not merely imprecise: the
  // country table's column x-spans collide with the base table's, so controls get
  // attributed to whichever header happens to overlap. Observed live: 24 country
  // columns but only 15 country inputs matched -- silently misplaced prices.
  //
  // So: find each table container, classify it by its OWN headers, keep only the
  // SKU-related ones, and resolve rows/columns strictly INSIDE each container.
  // Rows are then paired across containers BY SKU NAME -- not by ordinal position.
  // Ordinal pairing looks right but is not: the containers are independent virtual
  // scrollers with different row heights (~72px vs ~96px), so one can be showing
  // SKUs 0-6 while the other shows 3-9, and index 0 then means different SKUs in
  // each -- prices land on the wrong row while every write reports success.
  const TABLE_SEL = '.ait-table,[class*="ait-table"]:not([class*="ait-table-"])';

  function grids() {
    const out = [];
    const seen = new Set();
    for (const t of deepAll(TABLE_SEL)) {
      if (!laidOut(t)) continue;
      // Outermost table only: .ait-table-container etc. are nested inside.
      let nested = false;
      try {
        for (const p of out) if (p.el.contains(t)) nested = true;
      } catch (e) { /* noop */ }
      if (nested || seen.has(t)) continue;
      const cols = columns(t);
      if (!cols.length) continue;               // 服务条款 table drops out here
      seen.add(t);
      out.push({ el: t, cols });
    }
    return out;
  }

  /* ----------------------------------------------------------------- rows */

  const ROW_SEL = 'tr,[role=row],[class*="table-row"],[class*="tableRow"]';
  const CTRL_SEL = 'input:not([type=hidden]),textarea,[role=combobox],button';

  function isTextish(el) {
    if (el.tagName === 'TEXTAREA') return true;
    if (el.tagName !== 'INPUT') return false;
    const t = (el.getAttribute('type') || 'text').toLowerCase();
    return t === 'text' || t === 'number' || t === 'tel' || t === 'search' || t === '';
  }

  // Ignore controls that belong to the page chrome rather than a SKU row.
  function relevant(el) {
    if (!laidOut(el)) return false;
    if (el.disabled) return false;
    if (el.tagName === 'INPUT') {
      const t = (el.getAttribute('type') || 'text').toLowerCase();
      if (t === 'checkbox' || t === 'radio' || t === 'file') return false;
    }
    return true;
  }

  function rowsFromDom(cols, root) {
    const cands = deepAll(ROW_SEL, root).filter(laidOut);
    const rows = [];
    for (const el of cands) {
      // Only leaf-most rows: skip a row that contains another row.
      let hasNested = false;
      try { hasNested = !!el.querySelector(ROW_SEL); } catch (e) { /* noop */ }
      if (hasNested) continue;
      const r = rect(el);
      rows.push({ el, y0: r.top, y1: r.bottom });
    }
    rows.sort((a, b) => a.y0 - b.y0);
    return rows;
  }

  // Fallback when no row element matches: cluster controls by vertical position.
  function rowsFromGeometry(ctrls) {
    const rows = [];
    for (const c of ctrls) {
      const r = rect(c.el);
      const mid = (r.top + r.bottom) / 2;
      let hit = rows.find((x) => Math.abs(x.mid - mid) < Math.max(18, r.height));
      if (!hit) { hit = { mid, y0: r.top, y1: r.bottom, el: null }; rows.push(hit); }
      hit.y0 = Math.min(hit.y0, r.top);
      hit.y1 = Math.max(hit.y1, r.bottom);
    }
    rows.sort((a, b) => a.y0 - b.y0);
    return rows;
  }

  function colByX(cols, x) {
    for (const c of cols) if (x >= c.x0 - 1 && x <= c.x1 + 1) return c;
    // Nearest column, for controls whose cell overflows its header slightly.
    let best = null, bestD = Infinity;
    for (const c of cols) {
      const d = x < c.x0 ? c.x0 - x : (x > c.x1 ? x - c.x1 : 0);
      if (d < bestD) { bestD = d; best = c; }
    }
    return bestD <= 24 ? best : null;
  }

  /* --------------------------------------------------------------- scan() */

  // Resolve the data rows of ONE grid: which controls sit in which column.
  function gridRows(grid) {
    const cols = grid.cols;
    const ctrls = deepAll(CTRL_SEL, grid.el).filter(relevant).map((el) => ({ el }));
    let rows = rowsFromDom(cols, grid.el);
    let src = 'dom';
    if (!rows.length) { rows = rowsFromGeometry(ctrls); src = 'geometry'; }

    const hdrBottom = Math.max.apply(null, cols.map((c) => rect(c.el).bottom));
    const out = [];
    for (const row of rows) {
      if (row.y1 <= hdrBottom + 1) continue;          // the header row itself
      const label = row.el ? txt(row.el) : '';
      // Virtual-scroll tables render a sentinel row ("—— 到底了 ——") and a summary
      // footer ("总sku数量：1"). Neither is a SKU; treating them as collapsed rows
      // would make apply() click them trying to expand.
      if (/^(——\s*到底了\s*——|没有更多|暂无数据)$/.test(label.trim())) continue;
      if (/^总sku数量/.test(label.trim())) continue;

      // STRATEGY 1 (preferred): cell ordinal -> header ordinal.
      //
      // Verified live: each grid renders exactly as many cells per row as it has
      // headers, in the same order (grid 0: 10/10, grid 1: 25/25). That makes the
      // mapping exact and, crucially, IMMUNE TO HORIZONTAL SCROLLING.
      //
      // Geometry is not: Playwright's click auto-scrolls to reveal its target, so
      // after touching a right-hand column the grid sits scrolled sideways, the
      // data columns slide under the sticky 颜色 column, and controls get
      // attributed to whichever header now overlaps them. That produced
      // `CONFLICT:['retailx2']`, a phantom `shipping` column, and country columns
      // dropping from 24 to 20 -- on a table whose data was actually correct.
      // Geometry stays only as the fallback for div-soup markup where the cell
      // count does not line up with the headers.
      const cells = {};
      let byIndex = false;
      let kidCells = [];
      if (row.el) {
        try { kidCells = [].slice.call(row.el.children).filter(laidOut); }
        catch (e) { /* noop */ }
      }
      if (kidCells.length === cols.length) {
        byIndex = true;
        for (let ci = 0; ci < cols.length; ci++) {
          const col = cols[ci];
          const cell = kidCells[ci];
          let inner = [];
          try {
            inner = [].slice.call(cell.querySelectorAll(CTRL_SEL)).filter(relevant);
          } catch (e) { /* noop */ }
          if (inner.length) {
            cells[col.key] = inner;
            continue;
          }
          // No form control: a trigger cell (物流属性 is a bare <div> reading 请选择)
          // or a static one. Keep only the interactive-looking ones.
          const t = txt(cell);
          if (!t || t === '-' || t === '**') continue;
          cell.setAttribute('data-abt-trigger', col.key);
          cells[col.key] = [cell];
        }
      }

      // STRATEGY 2 (fallback): attribute each control to the column whose header
      // x-span contains its centre. Only used when the cell count disagrees with
      // the header count.
      const mine = ctrls.filter((c) => {
        const r = rect(c.el);
        const mid = (r.top + r.bottom) / 2;
        return mid > row.y0 - 1 && mid < row.y1 + 1;
      });
      if (!byIndex) {
        if (!mine.length && !label) continue;
        for (const c of mine) {
          const r = rect(c.el);
          const col = colByX(cols, (r.left + r.right) / 2);
          if (!col) continue;
          (cells[col.key] = cells[col.key] || []).push(c.el);
        }
        if (row.el) {
          let kids = [];
          try { kids = [].slice.call(row.el.children).filter(laidOut); } catch (e) { /* noop */ }
          for (const cell of kids) {
            const r = rect(cell);
            const col = colByX(cols, (r.left + r.right) / 2);
            if (!col || cells[col.key]) continue;
            const t = txt(cell);
            if (!t || t === '-' || t === '**') continue;
            cell.setAttribute('data-abt-trigger', col.key);
            cells[col.key] = [cell];
          }
        }
      } else if (!Object.keys(cells).length && !label) {
        continue;
      }

      out.push({ row, label: label.slice(0, 120), sku: skuName(label),
                 cells, ctrlCount: mine.length,
                 src: byIndex ? 'index' : src });
    }
    return out;
  }

  /* ------------------------------------------------- virtual scroll support */

  // The SKU editor is a VIRTUAL list: with 10 SKUs only ~7 rows exist in the DOM
  // at a time (verified live -- holder scrollHeight 988 vs clientHeight 500).
  // Rows outside the window are simply absent, so a single set() can never cover
  // them. Worse, the two grids (base fields / country prices) are SEPARATE
  // scrollers stacked vertically: setting scrollTop on one does NOT move the
  // other, so their rendered windows can drift apart. Pairing rows by ordinal
  // position across grids would then put a price on the wrong SKU.
  //
  // Two things follow, both implemented here:
  //   1. Rows are paired across grids by SKU NAME, never by index.
  //   2. The driver fills in passes, scrolling all holders together between them.
  //
  // Growing the holder via CSS does NOT help: rc-virtual-list computes its window
  // from React state, not from the element's real height (tried; row count stayed
  // at 7 with height forced to 1600px).
  // Match the SCROLLER only, never its `-inner` child (the inner element holds the
  // rows but is not the thing with the scrollbar).
  const HOLDER_SEL = '.ait-table-tbody-virtual-holder,[class*="virtual-holder"]';

  function isInner(el) {
    return /(-inner|_inner)\b/.test(' ' + (el.className || '') + ' ')
      || /-inner$/.test(String(el.className || '').split(/\s+/).pop() || '');
  }

  function holders() {
    return deepAll(HOLDER_SEL).filter((h) => laidOut(h) && !isInner(h));
  }

  // Is this a virtual list, i.e. are there SKUs the DOM is not currently showing?
  //
  // Do NOT answer this with `scrollHeight > clientHeight`: the page caps the
  // holder with its own inline max-height, and anything that disturbs that style
  // makes a virtual list look non-virtual -- at which point the driver fills one
  // screenful and reports success. The authoritative signal is the page's own
  // 总sku数量 footer compared with how many rows are in the DOM.
  function isVirtual(nRendered, total) {
    if (total !== null && total > nRendered) return true;
    return holders().some((h) => h.scrollHeight - h.clientHeight > 2);
  }

  // The row label starts with the SKU name; the rest is that grid's cell text.
  // Grid 1 renders the name alone; grid 0 appends its own columns, and WHAT it
  // appends changes as fields get filled:
  //     unset:  "1602A blue-是否原箱**请选择0 / 50"
  //     set:    "1602A blue-否**普货0 / 50"
  // Splitting on the literal "-是否原箱" therefore stopped working the moment
  // 是否原箱 had a value, the name stopped matching across grids, that row dropped
  // out of the intersection, and every later row shifted by one -- reported as
  // dozens of bogus price mismatches on data that was actually correct.
  //
  // So cut at the first STRUCTURAL separator instead of at any field's text: the
  // name is everything before the "-" that introduces the next cell, or before the
  // "**" marker, whichever comes first. SKU names are ASCII-only (enforced in
  // sales_attrs.py), so a "-" belonging to the name itself is possible -- hence we
  // cut at the LAST "-" that is followed by a non-ASCII char or "**", which is
  // where the page's own text begins.
  function skuName(label) {
    let s = (label || '').trim();
    if (!s) return '';
    const star = s.indexOf('**');
    if (star > 0) s = s.slice(0, star);
    // Trailing per-cell counter, e.g. "0 / 50".
    s = s.replace(/\s*\d+\s*\/\s*\d+\s*$/, '');
    // Cut at a "-" that begins page text (next char is non-ASCII, i.e. Chinese).
    const m = /-(?=[^\x00-\x7f])/.exec(s);
    if (m) s = s.slice(0, m.index);
    return s.trim();
  }

  // Scroll every virtual holder to the same fraction and report what is rendered.
  // Scrolling changes no data, so it is not a red-line concern.
  function scrollTo(frac) {
    const hs = holders();
    for (const h of hs) {
      const max = h.scrollHeight - h.clientHeight;
      h.scrollTop = Math.max(0, Math.min(max, Math.round(max * frac)));
    }
    return JSON.stringify({
      ok: true, holders: hs.length,
      at: hs.map((h) => ({ top: Math.round(h.scrollTop),
                           max: Math.round(h.scrollHeight - h.clientHeight) })),
    });
  }

  // Scroll so that a named SKU is inside every holder's window. Each holder is
  // nudged by its own delta -- they have different row heights and paddings, so a
  // shared scrollTop would not line them up.
  // Scroll so that a named SKU is inside every holder's window. Each holder is
  // nudged by its own delta -- they have different row heights and paddings, so a
  // shared scrollTop would not line them up.
  //
  // `frac` (0..1) is where the caller believes the row sits in the FULL list. It
  // matters when the row is not in the DOM at all: stepping blindly forward can
  // overshoot, and once the target is above the window a forward step moves away
  // from it forever. Seeking to a fraction is monotone in the target instead.
  function scrollToSku(name, frac) {
    const hs = holders();
    const moved = [];
    for (const h of hs) {
      let rows = [];
      try { rows = [].slice.call(h.querySelectorAll(ROW_SEL)).filter(laidOut); }
      catch (e) { /* noop */ }
      const hit = rows.filter((r) => skuName(txt(r)) === name)[0];
      const hr = rect(h);
      const max = h.scrollHeight - h.clientHeight;
      if (hit) {
        const rr = rect(hit);
        // Already comfortably inside? leave it alone.
        if (rr.top >= hr.top + 4 && rr.bottom <= hr.bottom - 4) { moved.push(0); continue; }
        const d = Math.round((rr.top + rr.bottom) / 2 - (hr.top + hr.bottom) / 2);
        h.scrollTop = Math.max(0, Math.min(max, h.scrollTop + d));
        moved.push(d);
      } else if (typeof frac === 'number' && frac >= 0) {
        const to = Math.max(0, Math.min(max, Math.round(max * frac)));
        moved.push(to - Math.round(h.scrollTop));
        h.scrollTop = to;
      } else {
        const d = h.clientHeight - 60;
        h.scrollTop = Math.max(0, Math.min(max, h.scrollTop + d));
        moved.push(d);
      }
    }
    return JSON.stringify({ ok: true, holders: hs.length, moved });
  }

  // Pull every holder onto the SAME first row.
  //
  // The grids are independent scrollers, so they drift apart as the driver works
  // (a combo pick in one grid can nudge only that grid). Drift shrinks the name
  // intersection, which shrinks how many rows a pass can fill -- and at the limit
  // the windows stop overlapping and the pass fills nothing. Aligning on a shared
  // anchor row restores a full window.
  //
  // The anchor is the LAST first-row among the holders: scrolling the others
  // forward to reach it always succeeds, whereas asking the furthest-scrolled
  // holder to go back could put the anchor outside its rendered window.
  function holderSkus(h) {
    let rows = [];
    try { rows = [].slice.call(h.querySelectorAll(ROW_SEL)).filter(laidOut); }
    catch (e) { /* noop */ }
    return rows.map((r) => skuName(txt(r))).filter((s) => s && !/^——|^总sku数量/.test(s));
  }

  // Scroll every holder so that ANCHOR is its first row.
  //
  // One shared scrollTop is not enough: the grids have different row heights
  // (measured live: ~72px vs ~96px), so identical offsets land on different SKUs.
  // And each scroll makes rc-virtual-list re-render, which changes what is in the
  // DOM -- so a single corrective nudge computed from the pre-scroll layout
  // undershoots. Hence: nudge, let the list re-render, measure again, repeat until
  // the anchor is actually at the top (or we run out of tries).
  //
  // `anchor` defaults to whichever holder is scrolled FURTHEST ahead, because
  // scrolling the others forward to catch up always works, while asking the
  // furthest holder to go back may put the anchor outside its rendered window.
  function realign(anchor) {
    const hs = holders();
    if (hs.length < 2) return JSON.stringify({ ok: true, holders: hs.length, moved: [] });

    if (!anchor) {
      // The reference order comes from the holder rendering the most rows.
      let ref = [];
      for (const h of hs) {
        const names = holderSkus(h);
        if (names.length > ref.length) ref = names;
      }
      let pos = -1;
      for (const h of hs) {
        const first = holderSkus(h)[0];
        const i = ref.indexOf(first);
        if (first && i > pos) { pos = i; anchor = first; }
      }
    }
    if (!anchor) return JSON.stringify({ ok: false, reason: 'no-anchor' });

    const moved = [];
    for (let pass = 0; pass < 6; pass++) {
      let allAligned = true;
      for (const h of hs) {
        const names = holderSkus(h);
        if (names[0] === anchor) continue;          // already there
        allAligned = false;
        let rows = [];
        try { rows = [].slice.call(h.querySelectorAll(ROW_SEL)).filter(laidOut); }
        catch (e) { /* noop */ }
        const hit = rows.filter((r) => skuName(txt(r)) === anchor)[0];
        const max = h.scrollHeight - h.clientHeight;
        if (hit) {
          const d = Math.round(rect(hit).top - rect(h).top);
          h.scrollTop = Math.max(0, Math.min(max, h.scrollTop + d));
          moved.push(d);
        } else {
          // Anchor not rendered here: step toward it by one row height and let the
          // next pass measure properly.
          const idx = names.indexOf(anchor);
          const step = idx < 0 ? (h.clientHeight - 60) : 0;
          if (!step) break;
          h.scrollTop = Math.max(0, Math.min(max, h.scrollTop + step));
          moved.push(step);
        }
      }
      if (allAligned) {
        return JSON.stringify({ ok: true, anchor, moved, passes: pass });
      }
    }
    return JSON.stringify({ ok: false, reason: 'did-not-converge', anchor, moved,
                            firsts: hs.map((h) => holderSkus(h)[0]) });
  }

  function windowState() {
    const hs = holders();
    return JSON.stringify({
      ok: true,
      holders: hs.map((h) => {
        let rows = [];
        try { rows = [].slice.call(h.querySelectorAll(ROW_SEL)).filter(laidOut); }
        catch (e) { /* noop */ }
        return {
          top: Math.round(h.scrollTop),
          max: Math.round(h.scrollHeight - h.clientHeight),
          skus: rows.map((r) => skuName(txt(r))).filter(Boolean),
        };
      }),
    });
  }

  // Put every grid's HORIZONTAL scroll back to 0 before resolving columns.
  //
  // Why (real failure): Playwright's click auto-scrolls to reveal its target, so
  // interacting with a right-hand column leaves the base grid scrolled sideways.
  // The columns then move under the sticky left-hand 颜色 column, whose x-span
  // stays put -- so controls get attributed to whichever header now overlaps them.
  // Observed live as `CONFLICT:['weightx2']` plus a phantom `shipping` column, on a
  // table whose data was in fact correct. At scrollLeft=0 the header spans are
  // canonical, which is the state the successful fills ran in.
  //
  // Horizontal position is pure presentation -- no value changes -- so this is safe.
  // Vertical scroll is NOT touched: that would change which rows exist.
  function resetHScroll() {
    const n = [];
    for (const g of grids()) {
      for (const el of deepAll('*', g.el)) {
        if (el.scrollWidth - el.clientWidth > 2 && el.scrollLeft !== 0) {
          el.scrollLeft = 0;
          n.push((el.className || el.tagName).toString().slice(0, 40));
        }
      }
    }
    return n;
  }

  function scan() {
    const hReset = resetHScroll();
    const gs = grids();
    const warn = [];
    if (hReset.length) warn.push(`已把 ${hReset.length} 个容器的横向滚动归零（保证列归属正确）`);
    if (!gs.length) {
      return { ok: false, reason: 'no-columns',
               hint: '找不到表头。是否在「SKU价格与库存」tab，且规格已生成 SKU 行？' };
    }

    // Per-grid rows, then pair them across grids BY SKU NAME.
    //
    // Ordinal pairing used to be good enough, but it is not safe on a virtual
    // list: the two grids are independent scrollers, so grid 0 can be showing
    // SKUs 0-6 while grid 1 shows 2-8. Index 0 would then mean different SKUs in
    // each grid and prices would land on the wrong row -- silently. Names are
    // rendered in both grids, so they are the reliable join key. Rows whose name
    // appears in only one grid are dropped from this pass (the driver scrolls and
    // rescans until every plan row has been covered).
    const per = gs.map((g) => ({ g, rows: gridRows(g) }));
    if (!per.some((p) => p.rows.length)) {
      return { ok: false, reason: 'no-rows',
               hint: '找到表头但没有 SKU 行。规格是否已生成？' };
    }

    const named = per.filter((p) => p.rows.length && p.rows.every((r) => r.sku));
    let use = per.filter((p) => p.rows.length);
    let order = [];           // list of row-tuples, one entry per logical SKU row
    let joinBy = 'sku';
    let nameSkew = [];        // unpaired names caused by a PARSE problem (fatal)
    let drift = [];           // unpaired names caused by scroll drift (recoverable)

    if (named.length === use.length && use.length > 1) {
      // Intersect the name sets: keep only SKUs every grid currently renders.
      const sets = use.map((p) => {
        const m = new Map();
        for (const r of p.rows) if (!m.has(r.sku)) m.set(r.sku, r);
        return m;
      });
      const common = use[0].rows.map((r) => r.sku)
        .filter((nm) => sets.every((s) => s.has(nm)));
      const onlySome = use.map((p) => p.rows.map((r) => r.sku)
        .filter((nm) => !common.includes(nm)))
        .map((names, gi) => ({ grid: gi, names })).filter((x) => x.names.length);
      order = common.map((nm) => sets.map((s) => s.get(nm)));

      // Distinguish the two reasons a name can appear in one grid but not another:
      //
      //  - SCROLL DRIFT: the grids are independent scrollers, so their windows can
      //    sit at different offsets. The unpaired names are then at the EDGES of
      //    each window and the windows still overlap. Recoverable -- realign and
      //    rescan; the driver does that and keeps going.
      //
      //  - PARSE SKEW: the same row yields different names in the two grids (e.g.
      //    skuName() failed to strip a newly-filled cell's text). Then a name is
      //    unpaired even though the windows cover the same rows, every later row
      //    shifts, and prices land on the WRONG SKU while each write reports
      //    success. Not recoverable by scrolling; the driver must abort.
      //
      // The discriminator: with pure drift, every unpaired name is missing from the
      // other grid ENTIRELY (its row is not rendered there). With parse skew, the
      // other grid has the same row count in that region but under another name --
      // i.e. both grids have unpaired names AND their windows overlap fully.
      const allSets = sets;
      const bothSides = onlySome.length === allSets.length;
      const fullyOverlapping = common.length === Math.min.apply(
        null, use.map((p) => p.rows.length));
      if (onlySome.length) {
        warn.push('本屏两表的 SKU 未完全配对: '
          + onlySome.map((x) => `表${x.grid}独有[${x.names.join('|')}]`).join(' ')
          + (bothSides && fullyOverlapping ? '（疑似名称解析不一致）' : '（虚拟滚动窗口错开，可重新对齐）'));
      }
      // Only flag a genuine parse problem. Drift is reported as `drift` and left
      // for the driver to fix by scrolling.
      if (bothSides && fullyOverlapping) nameSkew = onlySome;
      else drift = onlySome;
    } else {
      // Single grid, or a grid without usable names: fall back to ordinal pairing
      // and require equal row counts, as before.
      const nRows = Math.max.apply(null, use.map((p) => p.rows.length));
      const mismatch = use.filter((p) => p.rows.length !== nRows);
      for (const m of mismatch) {
        warn.push(`一个表格容器有 ${m.rows.length} 行（其余 ${nRows} 行），已忽略：`
                  + m.g.cols.slice(0, 3).map((c) => c.key).join(','));
      }
      use = use.filter((p) => p.rows.length === nRows);
      joinBy = 'index';
      for (let i = 0; i < nRows; i++) order.push(use.map((p) => p.rows[i]));
    }
    const mismatchN = per.length - use.length;

    const merged = [];
    const allCols = [];
    for (let i = 0; i < order.length; i++) {
      const cells = {};
      const conflicts = [];
      let label = '';
      let ctrlCount = 0;
      const parts = [];
      let sku = '';
      for (const r of order[i]) {
        if (!r) continue;
        parts.push(r.row);
        ctrlCount += r.ctrlCount;
        if (r.sku && !sku) sku = r.sku;
        if (r.label && r.label.length > label.length) label = r.label;
        for (const k of Object.keys(r.cells)) {
          (cells[k] = cells[k] || []).push.apply(cells[k], r.cells[k]);
        }
      }
      for (const k of Object.keys(cells)) {
        if (k !== 'package' && cells[k].length > 1) conflicts.push(k + 'x' + cells[k].length);
      }
      merged.push({ row: parts[0] || { el: null, y0: 0, y1: 0 }, parts,
                    label, sku, cells, conflicts, ctrlCount });
    }
    for (const p of use) for (const c of p.g.cols) allCols.push(c);

    if (!allCols.some((c) => c.key === 'retail')) warn.push('未找到基础「零售价(CNY)」列');

    const summary = merged.map((r, i) => ({
      i,
      label: r.label,
      sku: r.sku,
      collapsed: r.ctrlCount === 0,
      fields: Object.keys(r.cells).filter((k) => !k.startsWith('cn:')).sort(),
      countries: Object.keys(r.cells).filter((k) => k.startsWith('cn:')).length,
      conflicts: r.conflicts,
    }));

    window[NS]._rows = merged;
    window[NS]._cols = allCols;

    // How many SKUs exist in TOTAL, not just in the rendered window. The page
    // prints it in the table footer; without it a virtual list looks complete
    // when it is only showing the first screenful.
    let total = null;
    for (const el of deepAll('*')) {
      if (el.children.length) continue;
      const m = /总sku数量\s*[:：]\s*(\d+)/.exec(txt(el));
      if (m) { total = parseInt(m[1], 10); break; }
    }

    return {
      ok: true, ver: VER,
      rowSource: use.map((p) => p.rows[0] ? p.rows[0].src : '?').join('+'),
      joinBy,
      nameSkew,
      drift,
      url: location.href,
      grids: use.map((p) => ({ nCols: p.g.cols.length, nRows: p.rows.length,
                               sample: p.g.cols.slice(0, 2).map((c) => c.key) })),
      ignoredGrids: mismatchN,
      virtual: isVirtual(merged.length, total),
      holders: holders().length,
      totalSkus: total,
      columns: allCols.map((c, i) => ({ i, key: c.key, label: c.label })),
      countryColumns: allCols.filter((c) => c.key.startsWith('cn:')).map((c) => c.key.slice(3)),
      rows: summary,
      warnings: warn,
    };
  }

  function need() {
    if (!window[NS]._rows) scan();
    return { rows: window[NS]._rows, cols: window[NS]._cols };
  }

  /* -------------------------------------------------------- mark / expand */

  // Tag elements with data attributes so the driver can hand a STABLE selector
  // to agent-browser. Snapshot refs cannot be used: they die on re-render.
  function mark() {
    const { rows } = need();
    for (const el of deepAll('[data-abt]')) el.removeAttribute('data-abt');
    for (const el of deepAll('[data-abt-row]')) el.removeAttribute('data-abt-row');
    let n = 0;
    rows.forEach((r, i) => {
      if (r.row.el) r.row.el.setAttribute('data-abt-row', String(i));
      for (const key of Object.keys(r.cells)) {
        r.cells[key].forEach((el, j) => {
          el.setAttribute('data-abt', i + '|' + key + '|' + j);
          n++;
        });
      }
    });
    return JSON.stringify({ ok: true, marked: n, rows: rows.length });
  }

  // Collapsed rows render a summary line with no inputs. Return a selector the
  // driver can click to expand.
  //
  // Target the row's FIRST CELL, not the row itself: a 30-column row is far wider
  // than the viewport, so a click aimed at the row's centre lands outside the
  // visible area and silently does nothing (agent-browser still reports success).
  // The first cell is narrow, near the left edge, and holds the summary text --
  // which is what a human clicks anyway.
  function expandTargets() {
    const { rows } = need();
    const out = [];
    rows.forEach((r, i) => {
      if (r.ctrlCount > 0) return;
      const el = r.row.el;
      if (!el) return;
      let target = el;
      let kids = [];
      try {
        kids = [].slice.call(el.children).filter(laidOut);
      } catch (e) { /* noop */ }
      if (kids.length) {
        // Prefer a narrow cell that actually carries text.
        const withText = kids.filter((k) => txt(k));
        target = (withText[0] || kids[0]);
      }
      target.setAttribute('data-abt-expand', String(i));
      out.push({ i, label: r.label, tag: target.tagName,
                 sel: '[data-abt-expand="' + i + '"]' });
    });
    return JSON.stringify({ ok: true, targets: out });
  }

  /* ------------------------------------------------------------ set/read  */

  // React/formily inputs ignore `el.value = x`: the framework tracks its own
  // state and the assignment never reaches it. Going through the prototype's
  // native setter and then dispatching a bubbling `input` event is what React's
  // synthetic event system actually listens to.
  function nativeSet(el, val) {
    const proto = el.tagName === 'TEXTAREA'
      ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    const s = val === null || val === undefined ? '' : String(val);
    try { el.focus({ preventScroll: true }); } catch (e) { el.focus(); }
    // Blank first so controls that append rather than replace end up correct.
    setter.call(el, '');
    el.dispatchEvent(new Event('input', { bubbles: true }));
    setter.call(el, s);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function commit(el) {
    el.dispatchEvent(new Event('blur', { bubbles: false }));
    el.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    try { el.blur(); } catch (e) { /* noop */ }
  }

  /* assignments: [{row:0, key:'retail', j:0, value:278.92}, ...] */
  function set(assignments) {
    const { rows } = need();
    const done = [], miss = [];
    for (const a of assignments) {
      const r = rows[a.row];
      const list = r && r.cells[a.key];
      const el = list && list[a.j || 0];
      if (!el || !isTextish(el)) { miss.push(a.row + '|' + a.key + '|' + (a.j || 0)); continue; }
      nativeSet(el, a.value);
      done.push(a.row + '|' + a.key + '|' + (a.j || 0));
    }
    // Commit AFTER every write: blurring between writes makes formily re-render
    // mid-batch and the later elements go stale.
    for (const a of assignments) {
      const r = rows[a.row];
      const list = r && r.cells[a.key];
      const el = list && list[a.j || 0];
      if (el && isTextish(el)) commit(el);
    }
    return JSON.stringify({ ok: miss.length === 0, wrote: done.length, missing: miss });
  }

  /* keys: ['retail','declared',...] plus 'cn:*' for every country column */
  function read(keys) {
    const { rows } = need();
    const want = keys && keys.length ? keys : null;
    const out = rows.map((r, i) => {
      const vals = {};
      for (const key of Object.keys(r.cells)) {
        if (want && !want.includes(key) && !(want.includes('cn:*') && key.startsWith('cn:'))) continue;
        const list = r.cells[key].filter(isTextish);
        if (!list.length) continue;
        vals[key] = list.length === 1 ? num(list[0].value) : list.map((e) => num(e.value));
      }
      return { i, label: r.label.slice(0, 60), values: vals };
    });
    return JSON.stringify({ ok: true, rows: out });
  }

  /* --------------------------------------------------------------- guard  */

  // RED LINE support. The driver calls this before every write. It answers two
  // questions the driver must never get wrong:
  //   1. are we still on the same document we scanned (no reload)?
  //   2. is there an unsaved-changes state we would destroy?
  // It also inventories the dangerous buttons so the driver's click blacklist
  // has something concrete to compare against.
  const DANGER = /(提交|发布|上架|删除|清空|重置|放弃|取消发布|下架)/;
  const SAVE = /^(保存|暂存|保存草稿|存草稿)$/;

  function guard() {
    const btns = deepAll('button,[role=button],[class*="btn"]')
      .filter(laidOut)
      .map((el) => ({ text: txt(el).slice(0, 24) }))
      .filter((b) => b.text);
    return JSON.stringify({
      ok: true, ver: VER,
      url: location.href,
      onPublishPage: /csp\.aliexpress\.com/.test(location.href),
      installedAt: window[NS]._born,
      danger: btns.filter((b) => DANGER.test(b.text)).map((b) => b.text),
      save: btns.filter((b) => SAVE.test(b.text)).map((b) => b.text),
    });
  }

  /* ------------------------------------------------------ combobox helper */

  // 是否原箱 is a combobox, not an input: mark its trigger so the driver can do
  // the click -> ArrowDown -> Enter keyboard dance (find-text-click is unreliable,
  // the options get covered by the overlay).
  // NOTE: there is deliberately no scroll/uncover helper here. agent-browser's own
  // `scrollintoview <sel>` command does that job, and the driver calls it before
  // every click (see open_control in sku_table.py). Hand-rolling it in JS was a
  // detour: it duplicated a native capability and still could not tell the driver
  // that a click was going to be refused.

  function markCombo(rowIdx, key) {
    const { rows } = need();
    const r = rows[rowIdx];
    const list = (r && r.cells[key]) || [];
    for (const el of deepAll('[data-abt-combo]')) el.removeAttribute('data-abt-combo');
    // Prefer the visible trigger box over the hidden search input inside it.
    let target = list.find((e) => e.getAttribute && e.getAttribute('role') === 'combobox');
    if (!target) target = list[0];
    if (!target) return JSON.stringify({ ok: false, reason: 'no-control' });
    const box = (target.closest && (target.closest('[class*="select-selector"]')
      || target.closest('[class*="select"]'))) || target;
    box.setAttribute('data-abt-combo', '1');
    return JSON.stringify({ ok: true, tag: box.tagName, text: txt(box).slice(0, 40) });
  }

  // Enumerate the options of the CURRENTLY OPEN combobox dropdown.
  //
  // The panel is portalled to <body>, so it is not reachable from the row. We
  // anchor on it by looking for a visible dropdown-ish container that holds an
  // option whose text is one of the expected values. Returning the real option
  // order lets the driver compute how many ArrowDown presses it needs instead of
  // hardcoding "是 is the second one" -- a guess that silently picks the wrong
  // value if the page ever reorders them.
  function comboOptions(expect) {
    const want = (expect && expect.length) ? expect : ['是', '否'];
    const PANEL = '[class*="select-dropdown"],[class*="dropdown"],[role=listbox],' +
                  '[class*="option-list"],[class*="选项"]';
    const OPT = '[role=option],li,[class*="select-item"],[class*="option"]';
    const panels = deepAll(PANEL).filter(laidOut);
    for (const p of panels) {
      let opts = [];
      try {
        opts = [].slice.call(p.querySelectorAll(OPT)).filter(laidOut);
      } catch (e) { /* noop */ }
      // Leaf-most only: an option wrapper can contain the option itself.
      opts = opts.filter((o) => {
        let nested = false;
        try { nested = !!o.querySelector(OPT); } catch (e) { /* noop */ }
        return !nested;
      });
      const texts = opts.map((o) => txt(o)).filter(Boolean);
      if (!texts.length) continue;
      if (!want.some((w) => texts.includes(w))) continue;
      opts.forEach((o, i) => o.setAttribute('data-abt-opt-i', String(i)));
      return JSON.stringify({
        ok: true, options: texts,
        selected: opts.findIndex((o) => /select|active|checked/i.test(o.className || '')),
      });
    }
    return JSON.stringify({
      ok: false, reason: 'no-open-dropdown',
      panels: panels.length,
      hint: '下拉没打开，或选项容器的 class 不在预期集合内',
    });
  }

  // Read back what a row's combobox / button cell now displays, so the driver can
  // confirm the selection landed instead of assuming the keypress worked.
  function cellText(rowIdx, key) {
    const { rows } = need();
    const r = rows[rowIdx];
    const list = (r && r.cells[key]) || [];
    if (!list.length) return JSON.stringify({ ok: false, reason: 'no-control' });
    const el = list[0];
    const box = (el.closest && (el.closest('td') || el.closest('[class*="cell"]')
      || el.closest('[class*="select"]'))) || el;
    return JSON.stringify({
      ok: true,
      text: txt(box).slice(0, 60),
      value: el.value === undefined ? null : el.value,
    });
  }

  // Mark the clickable thing for a modal-opening column (物流属性).
  //
  // On the live page this cell has NO <button>: it is a <div> reading 请选择. So
  // prefer a real button when one exists, otherwise click the innermost element
  // that actually carries the 请选择 / current-value text -- clicking the outer
  // cell can land on padding that the micro-app does not treat as a hit.
  function markButton(rowIdx, key) {
    const { rows } = need();
    const r = rows[rowIdx];
    const list = (r && r.cells[key]) || [];
    for (const el of deepAll('[data-abt-btn]')) el.removeAttribute('data-abt-btn');
    let b = list.find((e) => e.tagName === 'BUTTON');
    if (!b) {
      const cell = list[0];
      if (!cell) return JSON.stringify({ ok: false, reason: 'no-control' });
      const want = txt(cell);
      let best = cell;
      let kids = [];
      try { kids = [].slice.call(cell.querySelectorAll('*')).filter(laidOut); } catch (e) { /* noop */ }
      for (const k of kids) {
        // Deepest node whose text is still the whole cell text.
        if (txt(k) === want) best = k;
      }
      b = best;
    }
    b.setAttribute('data-abt-btn', '1');
    return JSON.stringify({ ok: true, tag: b.tagName, text: txt(b).slice(0, 40) });
  }

  window[NS] = {
    ver: VER,
    _born: window[NS] && window[NS]._born ? window[NS]._born : Date.now(),
    _rows: null, _cols: null,
    scan: () => JSON.stringify(scan()),
    mark, expandTargets, set, read, guard, markCombo, markButton,
    comboOptions, cellText,
    scrollTo, scrollToSku, windowState, realign,
    rescan: () => { window[NS]._rows = null; return JSON.stringify(scan()); },
  };
  return JSON.stringify({ installed: true, ver: VER, url: location.href });
})()
