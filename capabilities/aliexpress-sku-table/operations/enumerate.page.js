(async () => {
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
