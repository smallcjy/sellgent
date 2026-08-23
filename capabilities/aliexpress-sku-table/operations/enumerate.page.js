(async () => {
  const capabilityContext = (() => { try { return __SELLGENT_WINDOWED_CONTEXT__; } catch { return null; } })();
  if (capabilityContext === 'aliexpress-regional-country-selection') {
    const payload = (() => { try { return __SELLGENT_PAYLOAD__; } catch { return undefined; } })();
    const fraction = (() => { try { return __SELLGENT_FRACTION__; } catch { return undefined; } })();
    const requestedRow = (() => { try { return __SELLGENT_ROW_KEY__; } catch { return undefined; } })();
    const row = 'regional-pricing';
    const column = 'countries';
    const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
    const box = (el) => { try { return el.getBoundingClientRect(); } catch { return null; } };
    const laidOut = (el) => {
      const rect = box(el);
      if (!rect || rect.width <= 0 || rect.height <= 0) return false;
      const style = getComputedStyle(el);
      return style.display !== 'none' && style.visibility !== 'hidden';
    };
    const deepAll = (selector, root = document) => {
      const found = [], seen = new Set();
      const walk = (node) => {
        if (!node || seen.has(node)) return;
        seen.add(node);
        try { found.push(...node.querySelectorAll(selector)); } catch { return; }
        let all = [];
        try { all = node.querySelectorAll('*'); } catch { return; }
        for (const el of all) if (el.shadowRoot) walk(el.shadowRoot);
      };
      walk(root);
      return found;
    };
    const parentAcross = (node) => {
      if (!node) return null;
      if (node.parentElement) return node.parentElement;
      const rootNode = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
      return rootNode && rootNode.host ? rootNode.host : null;
    };
    const visuallyPresent = (element) => {
      if (!laidOut(element)) return false;
      let current = element;
      for (let depth = 0; current && depth < 20; depth++, current = parentAcross(current)) {
        const style = getComputedStyle(current);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || Number(style.opacity) === 0) return false;
      }
      return true;
    };
    const labelledText = (control) => {
      const aria = clean(control.getAttribute('aria-label'));
      if (aria) return aria;
      for (const label of control.labels || []) {
        const value = clean(label.textContent);
        if (value) return value;
      }
      let current = control;
      for (let depth = 0; current && depth < 6; depth++, current = parentAcross(current)) {
        const value = clean(current.textContent);
        if (value && value.length <= 40) return value;
      }
      return null;
    };
    const visibleOptionSurface = (control, name, root) => {
      for (const label of control.labels || []) {
        if (clean(label.textContent) === name && laidOut(label)) return label;
      }
      let current = control;
      for (let depth = 0; current && depth < 6; depth++, current = parentAcross(current)) {
        if (clean(current.textContent) === name && laidOut(current)) return current;
        if (current === root) break;
      }
      return null;
    };
    const optionState = (control) => (
      typeof control.checked === 'boolean'
        ? control.checked
        : control.getAttribute('aria-checked') === 'true'
    );
    const checkboxControls = (root = document) => deepAll('input[type="checkbox"],[role="checkbox"]', root);
    const countryPopup = () => {
      const selectAllControls = checkboxControls().filter((control) => labelledText(control) === '全选');
      for (const selectAll of selectAllControls) {
        const selectAllSurface = visibleOptionSurface(selectAll, '全选', null);
        if (!selectAllSurface || !visuallyPresent(selectAllSurface)) continue;
        let current = parentAcross(selectAll);
        for (let depth = 0; current && depth < 14; depth++, current = parentAcross(current)) {
          const controls = checkboxControls(current);
          if (controls.length < 100) continue;
          const search = deepAll('input[type="search"],input[role="combobox"],input[type="text"]', current)
            .find((input) => clean(input.getAttribute('placeholder')) === '请选择');
          if (search && laidOut(current)) return current;
        }
      }
      return null;
    };
    const countryOptions = () => {
      const root = countryPopup();
      const options = new Map();
      if (!root) return { root: null, options };
      const controls = checkboxControls(root);
      for (const control of controls) {
        const name = labelledText(control);
        const surface = name ? visibleOptionSurface(control, name, root) : null;
        if (name && name !== '全选' && surface && !options.has(name)) {
          options.set(name, { control, surface });
        }
      }
      return { root, options };
    };
    const regionalTrigger = () => {
      const candidates = [];
      const labels = deepAll('label,span,div').filter((el) => laidOut(el) && clean(el.textContent) === '区域零售价');
      for (const label of labels) {
        const labelRect = box(label);
        let parent = label.parentElement;
        for (let depth = 0; parent && depth < 7; depth++, parent = parent.parentElement) {
          for (const control of deepAll('[role="combobox"],input', parent)) {
            if (!laidOut(control) || control.disabled) continue;
            const rect = box(control);
            if (!rect || !labelRect || Math.abs(rect.top - labelRect.top) > 140) continue;
            let surface = control.closest && control.closest('.ait-select-selector');
            if (!surface || !laidOut(surface)) {
              let current = parentAcross(control);
              for (let climb = 0; current && climb < 5; climb++, current = parentAcross(current)) {
                if (laidOut(current)) { surface = current; break; }
              }
            }
            if (!surface) continue;
            candidates.push({ control, surface, score: depth * 1000 + Math.abs(rect.top - labelRect.top) + Math.abs(rect.left - labelRect.right) / 10 });
          }
        }
      }
      candidates.sort((left, right) => left.score - right.score);
      return candidates[0] || null;
    };
    const selectedFromHeaders = () => {
      const selected = new Set();
      const semanticHeaders = deepAll('th,[role="columnheader"]');
      const headers = semanticHeaders.length > 0
        ? semanticHeaders
        : deepAll('[class*="columnheader"],[class*="table-th"],[class*="head-cell"],[class*="header-cell"]');
      for (const header of headers) {
        const bare = clean(header.textContent)
          .replace(/^[\s*✱＊]+/, '')
          .replace(/\s*[（(]\s*CNY\s*[）)]\s*/gi, '')
          .replace(/\s+/g, '');
        const match = /^(.+?)零售价$/.exec(bare);
        const name = match?.[1];
        if (name && name.length <= 32 && !name.includes('零售价')) selected.add(name);
      }
      return selected;
    };
    const selectedFromOptions = (options) => new Set(
      [...options].filter(([, option]) => optionState(option.control)).map(([name]) => name),
    );
    const canonical = (selected) => JSON.stringify([...selected].sort());
    const currentSelection = () => {
      const { options } = countryOptions();
      return options.size >= 100 ? selectedFromOptions(options) : selectedFromHeaders();
    };
    const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
    const activate = (element) => {
      const rect = box(element);
      const init = {
        bubbles: true,
        cancelable: true,
        composed: true,
        button: 0,
        buttons: 1,
        clientX: rect ? rect.left + rect.width / 2 : 0,
        clientY: rect ? rect.top + rect.height / 2 : 0,
      };
      if (typeof PointerEvent === 'function') {
        element.dispatchEvent(new PointerEvent('pointerdown', init));
      }
      element.dispatchEvent(new MouseEvent('mousedown', init));
      if (typeof element.focus === 'function') element.focus();
      if (typeof PointerEvent === 'function') {
        element.dispatchEvent(new PointerEvent('pointerup', { ...init, buttons: 0 }));
      }
      element.dispatchEvent(new MouseEvent('mouseup', { ...init, buttons: 0 }));
      element.dispatchEvent(new MouseEvent('click', { ...init, buttons: 0 }));
    };
    const openOptions = async () => {
      let found = countryOptions();
      if (found.options.size >= 100) return found;
      const trigger = regionalTrigger();
      if (!trigger) return found;
      activate(trigger.surface);
      const deadline = Date.now() + 3500;
      while (Date.now() < deadline) {
        await pause(100);
        found = countryOptions();
        if (found.options.size >= 100) return found;
      }
      return found;
    };
    const closeOptions = async () => {
      const closed = () => !countryPopup();
      const waitForClosed = async () => {
        const deadline = Date.now() + 750;
        while (Date.now() < deadline) {
          await pause(75);
          if (closed()) return true;
        }
        return false;
      };
      if (closed()) return true;

      const trigger = regionalTrigger();
      if (trigger) {
        const escape = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true, composed: true };
        trigger.control.dispatchEvent(new KeyboardEvent('keydown', escape));
        trigger.control.dispatchEvent(new KeyboardEvent('keyup', escape));
        if (typeof trigger.control.blur === 'function') trigger.control.blur();
        if (await waitForClosed()) return true;
      }

      activate(document.body);
      if (await waitForClosed()) return true;

      const popup = countryPopup();
      const outside = deepAll('h1,h2,h3,h4,[role="heading"],div,span')
        .filter((element) => clean(element.textContent) === 'SKU价格与库存' && laidOut(element) && (!popup || !popup.contains(element)))
        .sort((left, right) => {
          const leftBox = box(left), rightBox = box(right);
          return (leftBox ? leftBox.width * leftBox.height : Infinity) - (rightBox ? rightBox.width * rightBox.height : Infinity);
        })[0];
      if (outside) {
        activate(outside);
        if (await waitForClosed()) return true;
      }
      return closed();
    };
    const result = (value) => JSON.stringify(value);
    if (payload === undefined) {
      if (fraction !== undefined || requestedRow !== undefined) {
        return result({ ok: true, row: requestedRow || row, fraction: fraction ?? 0, holders: 0 });
      }
      if (!regionalTrigger()) {
        return result({ ok: false, supported: false, reason: 'regional-country-selector-not-found' });
      }
      return result({
        ok: true,
        supported: true,
        url: location.href,
        totalRows: 1,
        virtual: false,
        columns: [{ key: column, label: 'Regional pricing countries' }],
        renderedRows: [{ key: row, label: 'Regional pricing' }],
      });
    }
    if (!payload || !Array.isArray(payload.targets) || payload.targets.length !== 1) {
      return result({ ok: false, url: location.href, totalRows: 1, rows: [row], targets: [], skips: [], written: [], error: 'Country selection needs exactly one collection target.' });
    }
    const requested = payload.targets[0];
    if (requested.row !== row || requested.column !== column || (requested.slot || 0) !== 0 || typeof requested.after !== 'string') {
      return result({ ok: false, url: location.href, totalRows: 1, rows: [row], targets: [], skips: [], written: [], error: 'The country collection target does not match this selector.' });
    }
    let desired;
    try { desired = JSON.parse(requested.after); } catch { desired = null; }
    if (!Array.isArray(desired) || desired.length === 0 || desired.some((name) => typeof name !== 'string' || !clean(name)) || new Set(desired).size !== desired.length) {
      return result({ ok: false, url: location.href, totalRows: 1, rows: [row], targets: [], skips: [], written: [], error: 'The requested country set contains an empty, non-text, or duplicate country.' });
    }
    desired.sort();
    const id = requested.id || `${row}\u0001${column}\u00010`;
    const before = canonical(currentSelection());
    if (payload.mode !== 'write') {
      return result({
        ok: true,
        url: location.href,
        totalRows: 1,
        rows: [row],
        targets: [{ id, row, column, slot: 0, before, after: JSON.stringify(desired) }],
        skips: [],
        written: [],
      });
    }
    if (typeof requested.before !== 'string' || requested.before !== before) {
      return result({ ok: false, url: location.href, totalRows: 1, rows: [row], targets: [], skips: [], written: [], error: 'The selected country set changed before the approved Action ran.' });
    }
    let opened = await openOptions();
    let options = opened.options;
    if (!opened.root) {
      return result({ ok: false, url: location.href, totalRows: 1, rows: [row], targets: [], skips: [], written: [], error: 'The regional country selector did not open after activating its visible .ait-select-selector surface.' });
    }
    if (options.size < 100) {
      await closeOptions();
      return result({ ok: false, url: location.href, totalRows: 1, rows: [row], targets: [], skips: [], written: [], resolvedOptions: options.size, error: `The opened regional selector exposed only ${options.size} named country checkboxes. This is a DOM locator failure, not a country-name mismatch.` });
    }
    if (canonical(selectedFromOptions(options)) !== before) {
      await closeOptions();
      return result({ ok: false, url: location.href, totalRows: 1, rows: [row], targets: [], skips: [], written: [], error: 'The opened selector does not match the approved country set.' });
    }
    const wanted = new Set(desired);
    const unavailable = desired.filter((country) => !options.has(country));
    if (unavailable.length > 0) {
      await closeOptions();
      return result({ ok: false, url: location.href, totalRows: 1, rows: [row], targets: [], skips: [], written: [], availableOptions: options.size, error: `Requested countries were not present in the opened selector: ${unavailable.join(', ')}.` });
    }
    let changed = 0;
    for (const [country, option] of options) {
      if (optionState(option.control) !== wanted.has(country)) {
        option.control.click();
        changed++;
        await pause(20);
      }
    }
    await pause(150);
    opened = countryOptions();
    options = opened.options;
    const after = canonical(selectedFromOptions(options));
    if (after !== JSON.stringify(desired)) {
      await closeOptions();
      return result({ ok: false, url: location.href, totalRows: 1, rows: [row], targets: [], skips: [], written: [], changed, error: 'The country selector did not reach the complete approved set.' });
    }
    const closed = await closeOptions();
    if (!closed) {
      return result({ ok: false, url: location.href, totalRows: 1, rows: [row], targets: [], skips: [], written: [], changed, error: 'The approved country set was applied and verified, but the selector could not be closed.' });
    }
    return result({
      ok: true,
      url: location.href,
      totalRows: 1,
      rows: [row],
      targets: [{ id, row, column, slot: 0, before: after, after }],
      skips: [],
      written: [id],
      changed,
    });
  }
  const text = (el) => ((el && el.textContent) || '').replace(/\s+/g, ' ').trim();
  const box = (el) => { try { return el.getBoundingClientRect(); } catch { return null; } };
  const laidOut = (el) => {
    const r = box(el);
    if (!r || r.width <= 0 || r.height <= 0) return false;
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  };
  const deepAll = (selector, root = document) => {
    const found = [], seen = new Set();
    const walk = (node) => {
      if (!node || seen.has(node)) return;
      seen.add(node);
      try { found.push(...node.querySelectorAll(selector)); } catch { return; }
      let all = [];
      try { all = node.querySelectorAll('*'); } catch { return; }
      for (const el of all) if (el.shadowRoot) walk(el.shadowRoot);
    };
    walk(root);
    return found;
  };
  const headerKey = (raw) => {
    const value = raw.replace(/^[\s*✱＊]+/, '').replace(/\s+/g, ' ').trim();
    const bare = value.replace(/\s*[（(]\s*CNY\s*[）)]\s*/gi, '').replace(/\s+/g, '');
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
    const country = /^(.+?)零售价$/.exec(bare);
    return country && country[1] && country[1].length <= 16 ? 'country:' + country[1] : null;
  };
  const headerSelector = 'th,[role=columnheader],[class*=columnheader],[class*="table-th"],[class*="head-cell"],[class*="header-cell"]';
  const skuKey = (label) => {
    let value = (label || '').trim();
    const marker = value.indexOf('**');
    if (marker > 0) value = value.slice(0, marker);
    value = value.replace(/\s*\d+\s*\/\s*\d+\s*$/, '');
    const suffix = /-(?=[^\x00-\x7f])/.exec(value);
    if (suffix) value = value.slice(0, suffix.index);
    return value.trim();
  };
  const rowKey = (row, label) => {
    const cells = [...row.children].filter(laidOut);
    const firstControl = cells.findIndex((cell) => {
      try { return !!cell.querySelector('input:not([type=hidden]),textarea,[role=combobox],button'); } catch { return false; }
    });
    if (firstControl > 0) {
      const parts = cells.slice(0, firstControl).map(text).filter(Boolean);
      if (parts.length > 0) return parts.join(' / ').slice(0, 120);
    }
    return skuKey(label);
  };
  const scan = () => {
    const rowSelector = 'tr,[role=row],[class*="table-row"],[class*="tableRow"]';
    const grids = [];
    for (const candidate of deepAll('.ait-table,table,[role=grid]')) {
      if (!laidOut(candidate) || grids.some((grid) => grid.el.contains(candidate))) continue;
      const headers = [];
      for (const el of deepAll(headerSelector, candidate)) {
        if (!laidOut(el)) continue;
        const label = text(el), key = headerKey(label);
        if (key) headers.push({ el, key, label });
      }
      const seenHeaders = new Set();
      const uniqueHeaders = headers.filter((header) => !seenHeaders.has(header.key) && seenHeaders.add(header.key));
      if (uniqueHeaders.length === 0) continue;
      const headerBottom = Math.max(...uniqueHeaders.map((h) => (box(h.el) || { bottom: -Infinity }).bottom));
      const rows = [];
      for (const el of deepAll(rowSelector, candidate)) {
        if (!laidOut(el)) continue;
        try { if (el.querySelector(rowSelector)) continue; } catch { continue; }
        const r = box(el);
        if (!r || r.bottom <= headerBottom + 1) continue;
        const label = text(el);
        if (!label || /^(——\s*到底了\s*——|没有更多|暂无数据|总sku数量)/.test(label)) continue;
        const key = rowKey(el, label);
        if (key) rows.push({ key, label: label.slice(0, 120) });
      }
      grids.push({ el: candidate, rows });
    }
    if (grids.length === 0) return { ok: false, reason: 'no-supported-table' };
    const duplicateKeys = grids.map((grid) => {
      const seen = new Set(), duplicates = new Set();
      for (const row of grid.rows) { if (seen.has(row.key)) duplicates.add(row.key); seen.add(row.key); }
      return [...duplicates];
    });
    const allNamed = grids.every((grid, index) => grid.rows.length > 0 && duplicateKeys[index].length === 0);
    let renderedRows = [];
    if (grids.length === 1 && allNamed) renderedRows = grids[0].rows;
    else if (allNamed) {
      const otherKeys = grids.slice(1).map((grid) => new Set(grid.rows.map((row) => row.key)));
      renderedRows = grids[0].rows.filter((row) => otherKeys.every((keys) => keys.has(row.key)));
    }
    const totalMatch = /总sku数量\s*[:：]\s*(\d+)/i.exec((document.body && document.body.innerText) || '');
    const totalRows = totalMatch ? Number(totalMatch[1]) : null;
    if (renderedRows.length === 0) return { ok: false, reason: duplicateKeys.some((keys) => keys.length > 0) ? 'duplicate-row-keys' : 'ambiguous-row-keys', totalRows };
    const holders = deepAll('.ait-table-tbody-virtual-holder,[class*="virtual-holder"]')
      .filter((el) => laidOut(el) && !/(-inner|_inner)\b/.test(String(el.className || '')));
    return {
      ok: true,
      url: location.href,
      totalRows,
      virtual: (totalRows !== null && totalRows > renderedRows.length)
        || holders.some((holder) => holder.scrollHeight > holder.clientHeight + 2),
      renderedRows,
      holders,
    };
  };
  const scroll = (fraction, holders) => {
    for (const holder of holders) {
      const max = Math.max(0, holder.scrollHeight - holder.clientHeight);
      holder.scrollTop = Math.round(max * fraction);
    }
  };
  const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
  const initial = scan();
  if (!initial.ok || !initial.totalRows || initial.totalRows < 1) {
    return JSON.stringify({ ok: false, reason: initial.reason || 'missing-total-row-count' });
  }
  scroll(0, initial.holders);
  await pause(350);
  const first = scan();
  if (!first.ok || first.url !== initial.url || first.totalRows !== initial.totalRows) {
    return JSON.stringify({ ok: false, reason: 'table-changed-before-enumeration' });
  }
  const rows = new Map();
  const collect = (window) => {
    for (const row of window.renderedRows) {
      const previous = rows.get(row.key);
      if (previous !== undefined && previous !== row.label) return `Row key ${row.key} described two different rows.`;
      rows.set(row.key, row.label);
    }
    return undefined;
  };
  const firstProblem = collect(first);
  if (firstProblem) return JSON.stringify({ ok: false, reason: 'row-key-conflict', hint: firstProblem });
  const rendered = Math.max(1, first.renderedRows.length);
  const windows = Math.max(1, Math.ceil(first.totalRows / Math.max(1, rendered - 1)));
  let scans = 1;
  for (let step = 1; step <= windows && rows.size < first.totalRows; step++) {
    scroll(step / windows, first.holders);
    await pause(350);
    const next = scan();
    scans++;
    if (!next.ok) return JSON.stringify({ ok: false, reason: next.reason || 'unreadable-table-scan' });
    if (next.url !== first.url) return JSON.stringify({ ok: false, reason: 'page-changed-during-enumeration' });
    if (next.totalRows !== first.totalRows) return JSON.stringify({ ok: false, reason: 'row-count-changed-during-enumeration' });
    const problem = collect(next);
    if (problem) return JSON.stringify({ ok: false, reason: 'row-key-conflict', hint: problem });
  }
  const complete = rows.size === first.totalRows;
  return JSON.stringify({
    ok: complete,
    ...(complete ? {} : { reason: 'incomplete-enumeration', hint: `Only ${rows.size} of ${first.totalRows} unique rows were observed.` }),
    totalRows: first.totalRows,
    enumeratedRows: rows.size,
    scans,
    virtual: first.virtual,
    rows: [...rows.entries()].map(([key, label]) => ({ key, label })),
  });
})()
