/* Page-side library for the 销售属性 (sales attributes) block on the CSP publish
 * page -- the control that CREATES the SKU rows. Installed once via
 * `agent-browser eval --stdin < sales_attrs.js`, then driven by one-line evals.
 *
 * WHY THIS IS SEPARATE FROM table.js
 * ---------------------------------
 * table.js addresses the SKU PRICE TABLE, which only exists after the sales
 * attributes have produced rows. This file runs BEFORE that table is meaningful,
 * so it deliberately shares no state with it. Building rows here re-renders the
 * price table, which is exactly why this step must come first (RED LINE 3: doing
 * it afterwards would discard already-filled prices).
 *
 * LAYOUT (verified live on draftId=1005012826055873)
 * -------------------------------------------------
 *   <div class="ait-formily-item">            <- the row, anchored by
 *     <label>销售属性</label>                     the label text
 *     <div class="color-selector-wrap">       <- ONE per attribute row
 *       <label class="ait-checkbox-wrapper">  <- row checkbox
 *       <div class="ait-select posting-field-color-sel">  <- 主色系 trigger
 *         <input class="ait-select-selection-search-input" role="combobox">
 *       <input class="ait-input" placeholder="自定义名称">  <- the SKU name
 *     ...one more wrap appears after a row is filled...
 *     <button>设 置</button>                   <- NOT part of this flow
 *
 * The number of `.color-selector-wrap` blocks is the row count: filling row N
 * makes row N+1 appear. So "did my row commit?" is answered by the wrap count
 * growing, not by guessing.
 *
 * The dropdown panel is portalled to <body>, so it cannot be found from the row;
 * we locate it by class and by the fact that it contains selectable options.
 */
(() => {
  const NS = '__abS';
  const VER = 3;

  function deepAll(sel, root) {
    const out = [];
    const seen = new Set();
    (function walk(r) {
      if (!r || seen.has(r)) return;
      seen.add(r);
      let hits = [];
      try { hits = [].slice.call(r.querySelectorAll(sel)); } catch (e) { /* noop */ }
      for (const h of hits) out.push(h);
      let all = [];
      try { all = [].slice.call(r.querySelectorAll('*')); } catch (e) { /* noop */ }
      for (const el of all) if (el.shadowRoot) walk(el.shadowRoot);
    })(root || document);
    return out;
  }

  const txt = (el) => ((el && el.textContent) || '').replace(/\s+/g, ' ').trim();

  function laidOut(el) {
    let r = null;
    try { r = el.getBoundingClientRect(); } catch (e) { return false; }
    if (!r || r.width <= 0 || r.height <= 0) return false;
    const st = getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none';
  }

  /* -------------------------------------------------------------- the block */

  function block() {
    const lab = deepAll('label').filter((l) => txt(l) === '销售属性')[0];
    if (!lab) return null;
    return lab.closest('.ait-formily-item');
  }

  // One entry per attribute row: its colour trigger and its name input.
  //
  // Rows are derived from the NAME INPUTS, not from `.color-selector-wrap`.
  // Reason (this was a real bug): `.color-selector-wrap` is the container that
  // holds ALL attribute rows, not one per row -- with a single empty row the page
  // showed nWrap=1 but nColorSel=2, because the wrap's own class also matches
  // `[class*="color-sel"]`. Deriving rows from the wrap therefore capped the row
  // count at 1 forever, so build could only ever create the first row.
  //
  // Every attribute row has exactly one 自定义名称 input, so counting those is the
  // reliable row count. Each row's colour trigger is then the `.ait-select` that
  // shares the nearest common ancestor with that input -- found by walking up from
  // the input until an ancestor contains a select, which keeps row N's trigger
  // from being confused with row N+1's.
  function attrRows() {
    const b = block();
    if (!b) return [];

    const names = deepAll('input.ait-input', b).filter((e) => {
      if (!laidOut(e)) return false;
      const ph = e.getAttribute('placeholder') || '';
      return ph.indexOf('自定义') > -1;
    });
    // Fall back to any visible text input if the placeholder ever changes.
    const list = names.length ? names
      : deepAll('input.ait-input', b).filter(laidOut);

    // Sort by on-screen position so index order matches what the user sees.
    list.sort((a, x) => {
      const ra = a.getBoundingClientRect();
      const rx = x.getBoundingClientRect();
      return (ra.top - rx.top) || (ra.left - rx.left);
    });

    const usedSel = new Set();
    return list.map((name, i) => {
      // Walk up from the name input until we find an ancestor that contains a
      // select we have not already assigned to an earlier row.
      let sel = null;
      let node = name.parentElement;
      for (let d = 0; d < 8 && node && !sel; d++) {
        let cands = [];
        try {
          cands = [].slice.call(node.querySelectorAll('.ait-select,[class*="color-sel"]'))
            .filter((s) => laidOut(s) && !usedSel.has(s)
                        && !s.classList.contains('color-selector-wrap'));
        } catch (e) { /* noop */ }
        // Prefer the dedicated colour select when present.
        sel = cands.filter((s) => /color-sel/.test(s.className || ''))[0] || cands[0] || null;
        node = node.parentElement;
      }
      if (sel) usedSel.add(sel);

      const rowEl = sel && name.compareDocumentPosition
        ? (name.closest('.color-selector-wrap') || name.parentElement)
        : name.parentElement;
      const cb = rowEl ? rowEl.querySelector('.ait-checkbox-input') : null;
      const chosen = sel ? txt(sel.querySelector('.ait-select-selection-item') || {}) : '';
      const ph = sel ? txt(sel.querySelector('.ait-select-selection-placeholder') || {}) : '';
      return {
        i, wrap: rowEl, sel, name, cb,
        colour: chosen,                       // '' while unset (placeholder shown)
        placeholder: ph,
        nameVal: name.value,
        checked: cb ? !!cb.checked : null,
      };
    });
  }

  function state() {
    const rows = attrRows();
    return JSON.stringify({
      ok: !!block(), ver: VER,
      url: location.href,
      n: rows.length,
      rows: rows.map((r) => ({
        i: r.i, colour: r.colour, placeholder: r.placeholder,
        name: r.nameVal, checked: r.checked,
        hasSel: !!r.sel, hasName: !!r.name,
      })),
    });
  }

  /* ------------------------------------------------------------ interaction */

  // NOTE: no scroll/uncover helper here on purpose.
  //
  // Building row 8 of 10 used to fail with "covered by div.ait-scene-form-footer":
  // the page has a sticky bottom toolbar, and a click's own scrollIntoViewIfNeeded
  // scrolls the MINIMUM amount, leaving the trigger flush against the bottom edge
  // underneath it. The fix is `agent-browser scrollintoview <sel>` before the click
  // (see open_colour in sales_attrs.py) -- a native command, not a JS reimplementation
  // of scrollIntoView + elementFromPoint probing, which is what was here before and
  // could not tell the driver that a click was about to be refused.

  // Tag the colour trigger of row i so the driver can issue a real Playwright
  // click. A JS el.click() is not used on purpose: this is a React/formily
  // micro-app and only a trusted event opens the dropdown.
  function markColour(i) {
    for (const e of deepAll('[data-abs-colour]')) e.removeAttribute('data-abs-colour');
    const r = attrRows()[i];
    if (!r || !r.sel) return JSON.stringify({ ok: false, reason: 'no-row-or-select', i });
    const box = r.sel.querySelector('.ait-select-selector') || r.sel;
    box.setAttribute('data-abs-colour', '1');
    return JSON.stringify({ ok: true, text: txt(box).slice(0, 40) });
  }

  function markName(i) {
    for (const e of deepAll('[data-abs-name]')) e.removeAttribute('data-abs-name');
    const r = attrRows()[i];
    if (!r || !r.name) return JSON.stringify({ ok: false, reason: 'no-row-or-input', i });
    r.name.setAttribute('data-abs-name', '1');
    return JSON.stringify({ ok: true, value: r.name.value });
  }

  // Enumerate the OPEN dropdown and tag each option by index. The panel is
  // portalled to <body>; we find it by class, and require it to hold options that
  // are not the attribute row itself.
  const PANEL = '.ait-select-dropdown,[class*="select-dropdown"]';
  const OPT = '.ait-select-item-option,[role=option],[class*="select-item-option"]';

  function options() {
    for (const e of deepAll('[data-abs-opt]')) e.removeAttribute('data-abs-opt');
    const panels = deepAll(PANEL).filter(laidOut);
    for (const p of panels) {
      let opts = [];
      try { opts = [].slice.call(p.querySelectorAll(OPT)).filter(laidOut); } catch (e) { /* noop */ }
      opts = opts.filter((o) => {
        let nested = false;
        try { nested = !!o.querySelector(OPT); } catch (e) { /* noop */ }
        return !nested;
      });
      if (!opts.length) continue;
      opts.forEach((o, i) => o.setAttribute('data-abs-opt', String(i)));
      return JSON.stringify({
        ok: true, n: opts.length,
        options: opts.map((o) => txt(o)).slice(0, 40),
        disabled: opts.map((o, i) => (/disabled/i.test(o.className || '') ? i : -1))
          .filter((x) => x >= 0),
        selected: opts.map((o, i) => (/selected/i.test(o.className || '') ? i : -1))
          .filter((x) => x >= 0),
      });
    }
    return JSON.stringify({ ok: false, reason: 'no-open-dropdown', panels: panels.length });
  }

  // Write the SKU name through React's own setter. Plain `el.value = x` is
  // ignored by formily -- it tracks its own state and never sees the assignment.
  function setName(i, value) {
    const r = attrRows()[i];
    if (!r || !r.name) return JSON.stringify({ ok: false, reason: 'no-row-or-input', i });
    const el = r.name;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    try { el.focus({ preventScroll: true }); } catch (e) { el.focus(); }
    setter.call(el, '');
    el.dispatchEvent(new Event('input', { bubbles: true }));
    setter.call(el, String(value));
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return JSON.stringify({ ok: true, value: el.value });
  }

  function commitName(i) {
    const r = attrRows()[i];
    if (!r || !r.name) return JSON.stringify({ ok: false, reason: 'no-row' });
    const el = r.name;
    el.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    try { el.blur(); } catch (e) { /* noop */ }
    return JSON.stringify({ ok: true });
  }

  // RED LINE support: identity token + an inventory of dangerous buttons, same
  // contract as table.js's guard(). If this object is gone, the document was
  // replaced and unsaved work is already lost.
  const DANGER = /(提交|发布|上架|删除|清空|重置|放弃|取消发布|下架)/;

  function guard() {
    return JSON.stringify({
      ok: true, ver: VER,
      url: location.href,
      installedAt: window[NS]._born,
      hasBlock: !!block(),
      danger: deepAll('button').filter(laidOut).map((b) => txt(b))
        .filter((t) => t && DANGER.test(t)).slice(0, 10),
    });
  }

  window[NS] = {
    ver: VER,
    _born: window[NS] && window[NS]._born ? window[NS]._born : Date.now(),
    state, markColour, markName, options, setName, commitName, guard,
  };
  return JSON.stringify({ installed: true, ver: VER, url: location.href });
})()
